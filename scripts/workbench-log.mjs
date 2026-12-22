// Native Claude evidence. Only assistant tool_use and its matching user
// tool_result can change state. Never search in prompts or returned prose.
import { localHistory } from './workbench-products.mjs';
import { diagnostic, JOURNAL_TIMEOUT_REASON, ProcessTimeout, wbName } from './workbench-host.mjs';
import { isDeepStrictEqual } from 'node:util';
import {
  entityTypeOf,
  equivalentLinearTools,
  extractAttachmentsField,
  extractCommentsPayload,
  fieldSelection,
  missingLinearTools,
  normalizeIssueEntity,
  selectionTruncatesComments,
  selectionTruncatesField,
  unwrapSingleEntity,
} from './linear-tools.mjs';
import { commentPages, failedResponse, isWrite, linearScope, listedResources, PERSISTED_COMMENTS_REASON, sameAsset, uuid } from './workbench-linear.mjs';

export const need = (ok, reason) => { if (!ok) throw new Error(reason); };
const linear = 'mcp__linear__';
// Real continuations also carry isMeta. Text and isMeta alone must
// never hide an instruction or grant publication rights.
export const hostNotice = row => row.rowSource === 'harness' && row.isMeta === true;
export function userText(row) {
  if (row.type !== 'user' || hostNotice(row)) return '';
  const body = row.message?.content;
  if (typeof body === 'string') return body;
  return Array.isArray(body) ? body.filter(p => p.type === 'text').map(p => p.text).join('\n') : '';
}

const calls = row => Array.isArray(row.message?.content) ? row.message.content : [];
const resultText = value => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length === 1 && value[0].type === 'text') return value[0].text;
  throw new Error('неоднозначный ответ Linear');
};

// Claude Code replaces large tool results (>~50 KB) with a short preview
// wrapped in <persisted-output> pointing to a local file. Never read or
// trust that file from the hook; treat it as an unparsed page requiring
// smaller list_comments pages via limit.
export function persistedOutput(event) {
  if (!event || event.is_error) return false;
  let text;
  try { text = resultText(event.content); } catch { return false; }
  const trimmed = text.trim();
  return trimmed.startsWith('<persisted-output>') && trimmed.endsWith('</persisted-output>');
}

// Native tool results can be plain text. Do not treat an explicit
// delivery refusal in a structured receipt as a successful handback.
export function successfulHandback(reply, requireDelivery = false) {
  if (!reply || reply.is_error) return false;
  const text = resultText(reply.content);
  if (!text?.trim()) return false;
  try {
    const data = JSON.parse(text);
    return !failedResponse(data) && data.delivered !== false &&
      (!requireDelivery || data.success === true || data.delivered === true);
  } catch { return !requireDelivery; }
}

const PARENT_TIMELINE_VERSION = 2;
const parentCallKind = name => typeof name !== 'string' ? null
  : name.startsWith(linear) ? 'linear'
  : ['Agent', 'Task'].includes(name) ? 'agent'
  : name === 'SendMessage' ? 'send'
  : null;

const isStringArray = value => Array.isArray(value) && value.every(item => typeof item === 'string');

export function verifyParentCheckedDirs(cwd, checkedDirs) {
  if (!isStringArray(checkedDirs)) return false;
  for (const dir of checkedDirs) {
    if (dir !== cwd && !localHistory(cwd, dir)) return false;
  }
  return true;
}

function restoreParentCheckpoint(cwd, checkpoint) {
  if (!checkpoint || typeof checkpoint !== 'object' || checkpoint.version !== PARENT_TIMELINE_VERSION) return null;
  if (typeof checkpoint.hasTimestamp !== 'boolean' || typeof checkpoint.lastDir !== 'string' ||
      typeof checkpoint.seenLinear !== 'boolean') return null;
  if (!Number.isSafeInteger(checkpoint.rowCount) || checkpoint.rowCount < 0) return null;
  if (!isStringArray(checkpoint.checkedDirs) || !isStringArray(checkpoint.tools) ||
      !isStringArray(checkpoint.agents) || !isStringArray(checkpoint.results)) return null;
  if (!Array.isArray(checkpoint.summaries) || !checkpoint.summaries.every(i => Number.isSafeInteger(i) && i >= 0)) return null;
  if (!Array.isArray(checkpoint.catalogs) || !Array.isArray(checkpoint.events) || !Array.isArray(checkpoint.keptCalls)) return null;
  if (!verifyParentCheckedDirs(cwd, checkpoint.checkedDirs)) return null;

  const catalogs = [];
  for (let i = 0; i < checkpoint.catalogs.length; i++) {
    const entry = checkpoint.catalogs[i];
    if (!entry || typeof entry !== 'object') return null;
    if (i === 0) {
      if (!isStringArray(entry.tools) || !isStringArray(entry.agents)) return null;
      catalogs.push({ tools: new Set(entry.tools), agents: new Set(entry.agents), index: 0 });
    } else {
      if (!isStringArray(entry.addTools) || !isStringArray(entry.delTools) ||
          !isStringArray(entry.addAgents) || !isStringArray(entry.delAgents)) return null;
      const prev = catalogs[i - 1];
      const nextTools = new Set(prev.tools);
      for (const name of entry.delTools) nextTools.delete(name);
      for (const name of entry.addTools) nextTools.add(name);
      const nextAgents = new Set(prev.agents);
      for (const name of entry.delAgents) nextAgents.delete(name);
      for (const name of entry.addAgents) nextAgents.add(name);
      catalogs.push({ tools: nextTools, agents: nextAgents, index: i });
    }
  }
  const keptCalls = new Map();
  for (const pair of checkpoint.keptCalls) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' ||
        !['linear', 'agent', 'send'].includes(pair[1])) return null;
    keptCalls.set(pair[0], pair[1]);
  }
  const ids = new Set();
  const results = new Set(checkpoint.results);
  const events = [];
  const serializedEvents = [];
  for (const entry of checkpoint.events) {
    if (!entry || typeof entry !== 'object') return null;
    if (entry.type === 'disconnect') {
      const ev = { type: 'disconnect' };
      events.push(ev);
      serializedEvents.push(ev);
      continue;
    }
    if (entry.type === 'tool_use') {
      if (typeof entry.id !== 'string' || !entry.id || typeof entry.name !== 'string' ||
          !entry.row || typeof entry.row !== 'object') return null;
      if (ids.has(entry.id)) return null;
      ids.add(entry.id);
      const kind = parentCallKind(entry.name);
      if (kind) {
        if (keptCalls.get(entry.id) !== kind || !Number.isInteger(entry.catalog) ||
            entry.catalog < 0 || entry.catalog >= catalogs.length) return null;
        const snap = catalogs[entry.catalog];
        events.push({ type: 'tool_use', id: entry.id, name: entry.name, input: entry.input,
          tools: snap.tools, agents: snap.agents, row: entry.row });
        serializedEvents.push(entry);
      } else {
        if (entry.catalog !== undefined || keptCalls.has(entry.id)) return null;
        const stub = { type: 'tool_use', id: entry.id, name: entry.name, input: {}, row: entry.row };
        events.push(stub);
        serializedEvents.push(stub);
      }
      continue;
    }
    if (entry.type === 'tool_result') {
      if (typeof entry.tool_use_id !== 'string' || !entry.tool_use_id ||
          !results.has(entry.tool_use_id) || !entry.row || typeof entry.row !== 'object') return null;
      events.push(entry);
      serializedEvents.push(entry);
      continue;
    }
    return null;
  }
  const tools = new Set(checkpoint.tools);
  const agents = new Set(checkpoint.agents);
  let currentCatalogIndex = Number.isInteger(checkpoint.currentCatalog) &&
    checkpoint.currentCatalog >= 0 && checkpoint.currentCatalog < catalogs.length
    ? checkpoint.currentCatalog : -1;
  if (currentCatalogIndex >= 0 &&
      (!isDeepStrictEqual(catalogs[currentCatalogIndex].tools, tools) ||
       !isDeepStrictEqual(catalogs[currentCatalogIndex].agents, agents))) {
    currentCatalogIndex = -1;
  }
  return {
    hasTimestamp: checkpoint.hasTimestamp,
    firstTimestamp: checkpoint.firstTimestamp,
    lastDir: checkpoint.lastDir,
    checkedDirs: new Set([cwd, ...checkpoint.checkedDirs]),
    tools,
    agents,
    catalogs,
    currentCatalogIndex,
    ids,
    results,
    keptCalls,
    events,
    serializedEvents,
    rowCount: checkpoint.rowCount,
    summaries: [...checkpoint.summaries],
    seenLinear: checkpoint.seenLinear,
  };
}

function createTimelineState(session, cwd, agentId, role, { compactEvents = false, restoredState = null, allowAdoptedRoleDelta = false } = {}) {
  const keepRows = !compactEvents;
  const tools = restoredState ? restoredState.tools : new Set();
  const agents = restoredState ? restoredState.agents : new Set();
  const ids = restoredState ? restoredState.ids : new Set();
  const results = restoredState ? restoredState.results : new Set();
  const keptCalls = restoredState ? restoredState.keptCalls : new Map();
  const catalogs = restoredState ? restoredState.catalogs : [];
  let currentCatalogIndex = restoredState ? restoredState.currentCatalogIndex : -1;
  let toolsSnap = null, agentsSnap = null;
  const rows = keepRows ? [] : null;
  const events = restoredState ? restoredState.events : [];
  const serializedEvents = compactEvents ? (restoredState ? restoredState.serializedEvents : []) : null;
  const instructions = [];
  const summaries = restoredState ? restoredState.summaries : [];
  const checkedDirs = restoredState ? restoredState.checkedDirs : new Set([cwd]);
  let compact, restored = false;
  let lastDir = restoredState ? restoredState.lastDir : cwd;
  let rowCount = restoredState ? restoredState.rowCount : 0;
  let hasTimestamp = restoredState ? restoredState.hasTimestamp : false;
  let firstTimestamp = restoredState ? restoredState.firstTimestamp : undefined;
  let seenLinear = restoredState ? restoredState.seenLinear : false;

  function invalidateCatalog() {
    currentCatalogIndex = -1;
    toolsSnap = null;
    agentsSnap = null;
  }

  function currentCatalog() {
    if (compactEvents) {
      if (currentCatalogIndex === -1) {
        currentCatalogIndex = catalogs.length;
        catalogs.push({ tools: new Set(tools), agents: new Set(agents), index: currentCatalogIndex });
      }
      return catalogs[currentCatalogIndex];
    }
    if (!toolsSnap) toolsSnap = new Set(tools);
    if (!agentsSnap) agentsSnap = new Set(agents);
    return { tools: toolsSnap, agents: agentsSnap };
  }

  function pushDisconnect() {
    const ev = { type: 'disconnect' };
    events.push(ev);
    if (compactEvents) serializedEvents.push(ev);
  }

  function finishCompact() {
    if (!compact.disconnected && [...compact.linearTools].some(name => !tools.has(name))) {
      pushDisconnect();
    }
    restored = Boolean(role);
    compact = undefined;
  }

  function feed(row) {
    const rowIndex = rowCount++;
    if (!hasTimestamp && row.timestamp) {
      hasTimestamp = true;
      firstTimestamp = row.timestamp;
    }
    if (keepRows) rows.push(row);
    const delta = row.type === 'attachment' ? row.attachment : row;
    const listing = delta?.type === 'agent_listing_delta', catalog = delta?.type === 'deferred_tools_delta';
    const boundary = row.type === 'system' && row.subtype === 'compact_boundary';
    if (!boundary && !listing && !catalog && !['assistant', 'user'].includes(row.type)) return;
    need((row.sessionId ?? row.session_id) === session && (row.agentId ?? undefined) === agentId,
      'другая сессия, папка или помощник в журнале');
    if (!checkedDirs.has(row.cwd)) {
      need(agentId === undefined && localHistory(cwd, row.cwd), 'другая сессия, папка или помощник в журнале');
      checkedDirs.add(row.cwd);
    }
    lastDir = row.cwd;
    // Claude re-advertises the catalog after automatic compaction. Only
    // the host's own boundary, summary and fresh tools allow one identical
    // Workbench listing. Never reset calls, results or assignment history.
    if (boundary) {
      if (compact?.optionalListing) finishCompact();
      need(!compact && row.level === 'info' && row.compactMetadata?.trigger === 'auto',
        'неподтверждённая граница сжатия');
      compact = {
        names: new Set([...agents].filter(wbName)),
        linearTools: new Set([...tools].filter(name => name.startsWith(linear))),
      };
      restored = false;
      tools.clear();
      agents.clear();
      invalidateCatalog();
      return;
    }
    if (compact && !compact.summary && row.type === 'user' && row.isCompactSummary === true &&
        calls(row).every(part => part.type === 'text')) {
      compact.summary = true;
      summaries.push(rowIndex);
      return;
    }
    if (compact && row.type === 'user' && hostNotice(row) && calls(row).every(part => part.type === 'text')) return;
    if (compact?.optionalListing && !catalog && !listing) finishCompact();
    if (compact) need(compact.summary && (catalog || listing), 'нет полного каталога после сжатия');
    if (listing || catalog) {
      const added = listing ? delta.addedTypes : delta.addedNames;
      const removed = listing ? delta.removedTypes : delta.removedNames;
      const set = listing ? agents : tools;
      need(Array.isArray(added) && Array.isArray(removed) && [...added, ...removed].every(v => typeof v === 'string'),
        'не удалось сверить изменения каталога');
      if (restored && listing) {
        need(![...added, ...removed].some(wbName), 'изменились роли после сжатия');
      }
      if (role && (compact || restored) && catalog) {
        need(!removed.some(name => role.tools.includes(name) && !role.optionalTools.includes(name)),
          'удалён обязательный инструмент после сжатия');
      }
      let closing = false;
      if (compact && listing) {
        const addedWb = new Set(added.filter(wbName));
        const rolesMatch = isDeepStrictEqual(addedWb, compact.names) ||
          (!role && allowAdoptedRoleDelta && addedWb.size > 0);
        need(compact.tools && !removed.some(wbName) && rolesMatch, 'изменились роли после сжатия');
        closing = true;
      }
      if (compact && catalog) {
        if (role && !compact.tools) {
          need(added.length, 'нет полного каталога после сжатия');
          requireTools({ tools: new Set(added) }, role);
        }
        compact.tools = true;
        // Claude may omit the listing only for a role with no helpers.
        if (role && !role.helpers.length && !compact.names.size) {
          compact.optionalListing = true;
        }
      }
      const removedLinear = catalog && removed.some(name => name.startsWith(linear));
      if (catalog && added.some(name => name.startsWith(linear))) seenLinear = true;
      if (removedLinear) {
        if (compact) compact.disconnected = true;
        pushDisconnect();
      }
      for (const name of removed) set.delete(name);
      for (const name of added) {
        need((!set.has(name) && !removed.includes(name)) || !wbName(name), 'неоднозначное определение роли');
        set.add(name);
      }
      if (added.length || removed.length) invalidateCatalog();
      if (closing) finishCompact();
      return;
    }
    if (agentId && userText(row).trim()) {
      instructions.push(row);
      events.push({ type: 'instruction' });
    }
    for (const part of calls(row)) {
      if (row.type === 'assistant' && part.type === 'tool_use') {
        need(part.id && !ids.has(part.id) && row.message.model !== '<synthetic>', 'неоднозначный вызов');
        ids.add(part.id);
        if (compactEvents) {
          const kind = parentCallKind(part.name);
          if (kind) {
            const snap = currentCatalog();
            keptCalls.set(part.id, kind);
            const rowMeta = { cwd: row.cwd, timestamp: row.timestamp };
            events.push({ type: 'tool_use', id: part.id, name: part.name, input: part.input,
              tools: snap.tools, agents: snap.agents, row: rowMeta });
            serializedEvents.push({ type: 'tool_use', id: part.id, name: part.name, input: part.input,
              catalog: snap.index, row: rowMeta });
          } else {
            const stub = { type: 'tool_use', id: part.id, name: part.name, input: {}, row: { timestamp: row.timestamp } };
            events.push(stub);
            serializedEvents.push(stub);
          }
        } else {
          const snap = currentCatalog();
          events.push({ ...part, tools: snap.tools, agents: snap.agents, row });
        }
      } else if (row.type === 'user' && part.type === 'tool_result') {
        need(part.tool_use_id && !results.has(part.tool_use_id), 'неоднозначный результат вызова');
        results.add(part.tool_use_id);
        if (compactEvents) {
          const kind = keptCalls.get(part.tool_use_id);
          if (kind === 'linear' || kind === 'send' || !ids.has(part.tool_use_id)) {
            const item = { type: 'tool_result', tool_use_id: part.tool_use_id,
              ...(part.is_error !== undefined ? { is_error: part.is_error } : {}),
              ...(part.content !== undefined ? { content: part.content } : {}),
              row: { cwd: row.cwd, timestamp: row.timestamp } };
            events.push(item);
            serializedEvents.push(item);
          } else if (kind === 'agent') {
            const item = { type: 'tool_result', tool_use_id: part.tool_use_id,
              ...(part.is_error !== undefined ? { is_error: part.is_error } : {}),
              row: { cwd: row.cwd, timestamp: row.timestamp } };
            events.push(item);
            serializedEvents.push(item);
          }
        } else {
          events.push({ ...part, row });
        }
      }
    }
  }

  function canCheckpoint() {
    return compactEvents && !compact && hasTimestamp;
  }

  function snapshot() {
    const encodedCatalogs = catalogs.map((entry, idx) => {
      if (idx === 0) return { tools: [...entry.tools], agents: [...entry.agents] };
      const prev = catalogs[idx - 1];
      return {
        addTools: [...entry.tools].filter(name => !prev.tools.has(name)),
        delTools: [...prev.tools].filter(name => !entry.tools.has(name)),
        addAgents: [...entry.agents].filter(name => !prev.agents.has(name)),
        delAgents: [...prev.agents].filter(name => !entry.agents.has(name)),
      };
    });
    return {
      version: PARENT_TIMELINE_VERSION,
      hasTimestamp,
      firstTimestamp: firstTimestamp ?? null,
      lastDir,
      checkedDirs: [...checkedDirs],
      tools: [...tools],
      agents: [...agents],
      catalogs: encodedCatalogs,
      currentCatalog: currentCatalogIndex,
      results: [...results],
      keptCalls: [...keptCalls.entries()],
      events: [...serializedEvents],
      rowCount,
      summaries: [...summaries],
      seenLinear,
    };
  }

  function finish() {
    if (compact?.optionalListing) finishCompact();
    need(lastDir === cwd, 'вернитесь в папку запуска Workbench');
    need(!compact, 'нет полного каталога после сжатия');
    const main = keepRows
      ? { rows, events, tools, agents, instructions, summaries, seenLinear }
      : { events, tools, agents, instructions, summaries, seenLinear };
    return { started: hasTimestamp ? Date.parse(firstTimestamp) : NaN, main };
  }

  return { feed, canCheckpoint, snapshot, finish };
}

export function createParentTimeline(session, cwd, checkpoint = null, { allowAdoptedRoleDelta = false } = {}) {
  if (checkpoint !== null) {
    const restored = restoreParentCheckpoint(cwd, checkpoint);
    if (!restored) return null;
    return createTimelineState(session, cwd, undefined, undefined, { compactEvents: true, restoredState: restored, allowAdoptedRoleDelta });
  }
  return createTimelineState(session, cwd, undefined, undefined, { compactEvents: true, allowAdoptedRoleDelta });
}

export function timeline(rows, session, cwd, agentId, role, options = {}) {
  const state = createTimelineState(session, cwd, agentId, role, { compactEvents: false, ...options });
  for (const row of rows) state.feed(row);
  return state.finish().main;
}

export function exactCall(log, id, input) {
  const index = log.events.findIndex(event => event.type === 'tool_use' && event.id === id);
  if (index === -1) throw Object.assign(new Error('текущий вызов ещё не появился в журнале'), { pending: true });
  const call = log.events[index];
  if (input) {
    // Workbench supplies this one default to the hook after logging ToolSearch.
    const implicit = call.name === 'ToolSearch' && !Object.hasOwn(call.input, 'max_results') &&
      input.tool_input?.max_results === 5;
    const expected = implicit ? { ...call.input, max_results: 5 } : call.input;
    need(call.name === input.tool_name && isDeepStrictEqual(expected, input.tool_input) &&
      !log.events.some(event => event.tool_use_id === id), 'аргументы или имя текущего вызова изменились');
  }
  return { call, prior: log.events.slice(0, index) };
}

export function available(catalog, role, nested = false) {
  need(catalog.agents.has(role.name), 'нет точного имени в списке вызывающей стороны');
  // Stages cannot see their scouts' private catalog. The scout must
  // prove its own required operations before its very first action.
  if (!nested) requireTools(catalog, role);
}

export function requireTools(catalog, role) {
  const linearRequired = [];
  for (const name of role.tools) {
    if (!name.startsWith('mcp__') || role.optionalTools.includes(name)) continue;
    if (name.startsWith(linear)) linearRequired.push(name);
    else need(catalog.tools.has(name), 'нет обязательного инструмента ' + name);
  }
  const missing = missingLinearTools(linearRequired, catalog.tools, { optionalTools: role.optionalTools });
  if (missing.length) need(false, 'нет обязательного инструмента ' + missing[0]);
}

export function helper(call, role, nested = false) {
  const args = call.input;
  need(['Agent', 'Task'].includes(call.name) && args.subagent_type === role.name &&
    !['model', 'effort', 'resume', 'isolation', 'mode'].some(key => Object.hasOwn(args, key)),
  'чужой помощник или переопределение запуска');
  available(call, role, nested);
}

function search(call, role, ready, required) {
  const query = call.input.query;
  need(typeof query === 'string' && query.startsWith('select:'), 'нужна точная загрузка схемы ToolSearch');
  const names = query.slice(7).split(',');
  const allowedRequired = Array.isArray(required) ? required : [required];
  if (!ready) need(names.length === 1 && allowedRequired.some(req => names[0] === linear + req), 'схема инструмента вне поручения');
  for (const name of names) {
    need(role.tools.includes(name) && call.tools.has(name), 'схема инструмента вне поручения');
  }
}

// Recognize only the QA recipe. No shell execution in the hook. Neither
// signed headers nor the upload URL are returned from this replay.
function putCommand(video, { url, headers }) {
  need(video && headers && typeof headers === 'object' && !Array.isArray(headers), 'нет параметров передачи QA');
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  return ['curl -fsS -X PUT --data-binary', quote('@' + video),
    ...Object.entries(headers).map(([k, v]) => '-H ' + quote(k + ': ' + v)),
    "-o /dev/null -w '%{http_code}'", quote(url)].join(' ');
}

// Keep every QA write linked to its own receipt until the end of replay.
// Reading first does not mean a late, contradictory receipt can be ignored.
function receiptId(write, id) {
  if (id == null) return;
  need(uuid(id) && (!write.returnedId || id === write.returnedId),
    'противоречие в идентификаторе записи QA');
  write.returnedId = id;
}

function reconcileWrites(writes, uncertain, op, data, pages, launch) {
  for (const [key, write] of writes) {
    const comment = write.name === linear + 'save_comment' || write.name === linear + 'PostComment';
    let matches;
    if (comment && (op === 'list_comments' || (op === 'RetrieveEntities' && extractCommentsPayload(data))) && pages.complete()) {
      matches = [...pages.items].filter(([id, body]) => id === write.returnedId || body.includes(launch.id))
        .map(([id, body]) => ({ id, body }));
    } else if (!comment && (op === 'get_issue' || op === 'RetrieveEntities') && listedResources(data)) {
      const entity = Array.isArray(data?.entities) ? data.entities[0] : data;
      const attachments = extractAttachmentsField(entity).items;
      matches = attachments?.filter(a => a.id === write.returnedId ||
        sameAsset(write.input.assetUrl, a.url) || a.title === write.input.title);
    } else continue;
    if (!matches?.length) continue;
    const item = matches[0];
    need(matches.length === 1 && item.id && (comment ? item.body === write.input.body :
      sameAsset(write.input.assetUrl, item.url) && item.title === write.input.title), 'противоречие при сверке записи QA');
    receiptId(write, item.id);
    write.observed = true;
    uncertain.delete(key);
  }
}

// A transient parent read after the QA launch can be replaced only by
// a new request for that task in the same turn, issued after the error.
// Retain every successful response (including conflicting identities).
// Publication read-back still uses the complete, unfiltered journal.
export function qaHistory(events, launch, target) {
  const reads = new Map(), failed = new Map(), recovered = new Set();
  let active = false;
  const isTargetRetrieve = input => Array.isArray(input?.entities) && input.entities.length === 1 &&
    input.entities[0]?.type === 'Issue' && [target.issue, target.issueId].includes(input.entities[0].id);
  for (const event of events) {
    if (event === launch) active = true;
    if (!active) continue;
    if (event.type === 'tool_use') {
      if (['Agent', 'Task', 'SendMessage'].includes(event.name) || isWrite(event.name.slice(linear.length))) {
        reads.clear();
        failed.clear();
      }
      const issue = event.name === linear + 'get_issue' && [target.issue, target.issueId].includes(event.input.id);
      const comments = event.name === linear + 'list_comments' && [target.issue, target.issueId].includes(event.input.issueId);
      const retrieve = event.name === linear + 'RetrieveEntities' && isTargetRetrieve(event.input);
      if (issue || comments || retrieve) reads.set(event.id, { event, retry: failed.get(event.name) });
      continue;
    }
    const read = reads.get(event.tool_use_id);
    if (!read) continue;
    const { name, input } = read.event;
    let data;
    try { data = JSON.parse(resultText(event.content)); } catch { /* not proof of recovery */ }
    if (event.is_error || failedResponse(data)) {
      failed.set(name, [...(failed.get(name) ?? []), read.event, event]);
    } else if (read.retry && failed.get(name) === read.retry) {
      let ok = false;
      if (name === linear + 'get_issue') {
        ok = data.uuid === target.issueId && data.id === target.issue;
      } else if (name === linear + 'list_comments') {
        ok = input.issueId === target.issueId && !input.cursor && Array.isArray(data.comments);
      } else if (name === linear + 'RetrieveEntities') {
        const ent = Array.isArray(data.entities) && data.entities.length === 1 ? data.entities[0] : null;
        const iss = ent && entityTypeOf(ent) === 'Issue' ? normalizeIssueEntity(ent) : null;
        const commentSel = fieldSelection(input?.selectByType, 'Issue', 'comments');
        ok = Boolean(iss && iss.uuid === target.issueId && iss.key === target.issue &&
          (commentSel === undefined || ((commentSel?.offset ?? 0) === 0 && Boolean(extractCommentsPayload(ent.comments)))));
      }
      if (ok) {
        for (const row of read.retry) recovered.add(row);
        failed.delete(name);
      }
    }
  }
  return events.filter(row => !recovered.has(row));
}

// Only observations available when a particular instruction was sent
// apply to that turn. These may revoke, never grant, a child's permission.
export function parentReads(events, read, instructions) {
  const calls = new Map(), turns = [];
  const relevant = new Set([
    'get_team', 'get_project', 'get_issue', 'get_document', 'save_issue', 'save_document', 'save_project', 'list_comments',
    'RetrieveEntities', 'ListTeams', 'CreateIssue', 'UpdateIssue', 'CreateDocument', 'UpdateDocument', 'CreateProject', 'UpdateProject',
  ]);
  let started = read === null, observations = [];
  for (const event of events) {
    if (event === instructions[turns.length]) {
      turns.push(observations);
      observations = [];
    }
    if (event.id === read) started = true;
    if (event.name?.startsWith(linear) && relevant.has(event.name.slice(linear.length))) calls.set(event.id, event);
    const call = calls.get(event.tool_use_id);
    if (!started || !call) continue;
    let data;
    try { data = JSON.parse(resultText(event.content)); } catch { /* revoke the exact failed read */ }
    observations.push([call.name.slice(linear.length), call.input, event.is_error || failedResponse(data) ? null : data]);
  }
  return { turns, concurrent: observations };
}

// Replaying through the *current* call prevents a later response authorizing
// an earlier action. The parent starts at the exact read named in its order.
export function replay(events, { target, id, role, read, turns = [], concurrent = [], bundle, requireIssue = false, complete = false, mayGreet = false, launch, publicationBody, checkPut, reconcile = false, linearFromTurn = 0 }) {
  const parent = id === 'orchestrator';
  const scopeRole = id === 'handoff-check' ? 'handoff' : id;
  const linked = parent || role.tools.some(name => name.startsWith(linear));
  const scope = linked && linearScope(bundle.binding, target, scopeRole, launch, publicationBody);
  let put, prepared, transfer, uploaded = false;
  let started = !parent, used = false, turn = 0;
  const linearBlocked = () => id === 'qa' && linearFromTurn > 0 && (turn - 1) < linearFromTurn;
  const ready = () => !linked || linearBlocked() || scope.ready();
  const searches = new Map(), transfers = new Set(), failedReads = new Set(), skippedBlocked = new Set();
  const pending = new Map(), uncertain = new Map(), earlier = new Map(), writes = new Map();
  const outcome = new Map();
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (event.type === 'tool_result' && event.tool_use_id) outcome.set(event.tool_use_id, { event, index: i });
  }
  const hookDiagnostic = id === 'qa' && bundle?.product && role?.name
    ? diagnostic(role.name, new Error(PERSISTED_COMMENTS_REASON), bundle.product).message
    : null;
  // Exact host-fingerprinted PreToolUse load-timeout refusals blocked the tool
  // before execution. Excusing them in append-only replay preserves earlier
  // stage steps without granting any new permissions or excusing real errors.
  const loadTimeoutDiagnostics = !parent && role?.name ? new Set([
    ...['ps', 'lsof', 'codesign'].flatMap(bin => [
      diagnostic(role.name, new ProcessTimeout(bin)).message,
      ...(bundle?.product ? [diagnostic(role.name, new ProcessTimeout(bin), bundle.product).message] : []),
    ]),
    diagnostic(role.name, new Error(JOURNAL_TIMEOUT_REASON)).message,
    ...(bundle?.product ? [diagnostic(role.name, new Error(JOURNAL_TIMEOUT_REASON), bundle.product).message] : []),
  ]) : null;
  const blockedCursorCall = (call, index) => {
    const entry = outcome.get(call.id);
    return !!entry && entry.event.is_error === true && entry.index > index &&
      !events.slice(index + 1, entry.index).some(e => e.type === 'instruction');
  };
  const matchesPlainHookBlock = (call, index, candidates) => {
    if (!candidates || !blockedCursorCall(call, index)) return false;
    let text;
    try { text = resultText(outcome.get(call.id).event.content); } catch { return false; }
    const trimmed = text.trim();
    if (!trimmed) return false;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') return false;
    } catch { /* plain text */ }
    const prefixes = ['PreToolUse:' + call.name + ' hook error: ', 'PreToolUse hook error: '];
    for (const msg of candidates) {
      if (trimmed === msg || prefixes.some(prefix => trimmed === prefix + msg)) return true;
    }
    return false;
  };
  const blockedLoadTimeout = (call, index) => matchesPlainHookBlock(call, index, loadTimeoutDiagnostics);
  const blockedPersistedWrite = (call, index) => {
    if (!hookDiagnostic || !blockedCursorCall(call, index)) return false;
    let text;
    try { text = resultText(outcome.get(call.id).event.content); } catch { return false; }
    const trimmed = text.trim();
    if (!trimmed) return false;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') return false;
    } catch { /* plain text */ }
    return trimmed === hookDiagnostic || trimmed.endsWith(': ' + hookDiagnostic) || trimmed.endsWith('\n' + hookDiagnostic);
  };
  const recovery = call => {
    const op = call.name.slice(linear.length);
    return id === 'qa' && ['save_comment', 'create_attachment_from_upload', 'PostComment', 'CreateAttachmentFromUpload'].includes(op);
  };
  const isSingleEntityRetrieve = (input, type) => Array.isArray(input?.entities) && input.entities.length === 1 && input.entities[0]?.type === type;
  const requestsIssueComments = input => fieldSelection(input?.selectByType, 'Issue', 'comments') !== undefined;
  let firstRead = linked && !parent && id !== 'qa', loaded;
  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    // The hook also sees reads completed since the latest instruction.
    // Never apply them retroactively to the preceding turn.
    if (linked && !complete && event === events.at(-1)) {
      for (const observation of concurrent) scope.outside(...observation);
    }
    if (event.type === 'instruction') {
      if (linked) for (const observation of turns[turn++] ?? []) {
        if (complete) scope.verifyParent(...observation);
        else scope.outside(...observation);
      }
      if (id === 'qa' && linked) {
        need(!pending.size && !transfer, 'нет ответа предыдущего поручения QA');
        scope.newTurn();
        put = prepared = undefined;
        uploaded = false;
      }
      continue;
    }
    if (event.type === 'disconnect') {
      need(!linked || !started, 'изменились инструменты Linear. Начните поручение с нового чтения');
      continue;
    }
    if (event.type === 'tool_result') {
      if (skippedBlocked.delete(event.tool_use_id)) continue;
      if (searches.has(event.tool_use_id)) {
        need(!event.is_error, 'нет загрузки инструмента: отказ ToolSearch при загрузке схемы Linear');
        const query = searches.get(event.tool_use_id);
        need(Array.isArray(event.content) && event.content.some(part =>
          part?.type === 'tool_reference' && 'select:' + part.tool_name === query),
        'нет загрузки инструмента: ToolSearch не вернул запрошенную схему Linear');
        if (firstRead) loaded = query;
        continue;
      }
      if (transfer && event.tool_use_id === transfer) {
        uploaded = !event.is_error && /^20[014]$/.test(resultText(event.content).trim());
        transfer = undefined;
        continue;
      }
      const previous = earlier.get(event.tool_use_id);
      if (previous) {
        let data;
        try { data = JSON.parse(resultText(event.content)); } catch { /* failed read */ }
        scope.outside(previous.name.slice(linear.length), previous.input,
          event.is_error || failedResponse(data) ? null : data, started);
        continue;
      }
      const call = pending.get(event.tool_use_id) ?? writes.get(event.tool_use_id);
      if (!call) continue;
      pending.delete(event.tool_use_id);
      const op = call.name.slice(linear.length);
      let data;
      try { data = JSON.parse(resultText(event.content)); } catch { /* handle unreadable results below */ }
      const persisted = data === undefined && persistedOutput(event);
      // Never swallow a contradictory parent or asset as a retryable error.
      const unwrapped = unwrapSingleEntity(data) ?? data;
      if (recovery(call)) {
        scope.destination(op, call.input, data);
        receiptId(call, unwrapped?.id);
      }
      if (event.is_error || failedResponse(data) || (recovery(call) && (!unwrapped?.id ||
          ['create_attachment_from_upload', 'CreateAttachmentFromUpload'].includes(op) && !unwrapped.url && !unwrapped.assetUrl))) {
        if (recovery(call)) {
          if (!call.observed) uncertain.set(call.id, call);
          continue;
        }
        if (id === 'qa' && (ready() || (linearFromTurn > 0 && !linearBlocked())) && ['get_issue', 'list_comments', 'RetrieveEntities'].includes(op)) {
          const isCommentRead = op === 'list_comments' || (op === 'RetrieveEntities' && requestsIssueComments(call.input));
          const keepPersisted = Object.hasOwn(call.input ?? {}, 'cursor') ||
            (op === 'RetrieveEntities' && (fieldSelection(call.input?.selectByType, 'Issue', 'comments')?.offset ?? 0) > 0);
          scope.invalidateRead(op, persisted, keepPersisted, call.input);
          if (!persisted || !isCommentRead) failedReads.add(op);
          continue;
        }
        if ((op === 'list_comments' || (op === 'RetrieveEntities' && requestsIssueComments(call.input))) && persisted && (ready() || (parent && call.reference))) {
          if (parent) scope.outside(op, call.input, null);
          continue;
        }
        if (parent && (call.reference || ready()) && ['get_project', 'get_issue', 'get_document', 'get_team', 'RetrieveEntities', 'ListTeams'].includes(op)) {
          scope.outside(op, call.input, null);
          continue;
        }
        if (parent && call.reference && (op === 'list_comments' || op === 'RetrieveEntities') && !scope.ownsCommentParent(op, call.input)) {
          scope.outside(op, call.input, null);
          continue;
        }
        throw new Error('Linear отказал. Сверьте результат чтением без повторной записи');
      }
      // A parallel child read can precede the project result. Validate it
      // independently. The project must still pass before any write.
      const assignedIssue = parent && target.projectId && (
        (op === 'get_issue' && (!target.issueId || [target.issueId, target.issue].includes(call.input.id))) ||
        (op === 'RetrieveEntities' && isSingleEntityRetrieve(call.input, 'Issue') &&
          (!target.issueId || [target.issueId, target.issue].includes(call.input.entities[0].id)))
      );
      const assignedDocument = parent && target.projectId && (
        (op === 'get_document' && uuid(call.input.id)) ||
        (op === 'RetrieveEntities' && isSingleEntityRetrieve(call.input, 'Document') && uuid(call.input.entities[0].id))
      );
      if (call.reference && !assignedIssue && !assignedDocument) scope.outside(op, call.input, data);
      else scope.result(op, call.input, data);
      failedReads.delete(op);
      if (id === 'qa' && ['prepare_attachment_upload', 'PrepareFileUpload'].includes(op)) {
        prepared = call.input;
        put = putCommand(launch.mainVideo, data.uploadRequest);
        need(!transfers.has(data.uploadRequest.url), 'повтор ссылки PUT. Получите новую ссылку');
        transfers.add(data.uploadRequest.url);
      }
      if (writes.size) reconcileWrites(writes, uncertain, op, data, scope.pages, launch);
      continue;
    }
    const { name, input } = event;
    if (!started) {
      if (target.create) {
        const creatingIssue = target.projectId === null;
        const priorProjectCreate = !creatingIssue && ((name === linear + 'save_project' && !Object.hasOwn(input, 'id')) || name === linear + 'CreateProject');
        const priorIssueCreate = creatingIssue && (
          (name === linear + 'save_issue' && !Object.hasOwn(input, 'id') && !input?.project) ||
          (name === linear + 'CreateIssue' && !input?.project)
        );
        if (priorProjectCreate || priorIssueCreate) {
          throw new Error('создание уже запрошено. Сначала сверьте состояние без повтора');
        }
      }
      if (event.id !== read) {
        if (name.startsWith(linear)) earlier.set(event.id, event);
        continue;
      }
      need(scope.initialTools().some(t => name === linear + t), 'нужно собственное чтение встроенного Linear');
      started = true;
    }
    if (parent && !name.startsWith(linear)) continue;
    if (!parent) {
      // Native completion is a control message, never a helper or MCP grant.
      if (name === 'SubagentHandback') {
        need((ready() || id === 'qa' && !used) && !pending.size, 'нет подтверждения перед возвратом');
        continue;
      }
      used = true;
      need(role.tools.includes(name), 'операция вне разрешений роли');
      requireTools(event, role);
    }
    if (name === 'ToolSearch') {
      if (linearBlocked() && typeof input?.query === 'string' && input.query.includes(linear)) {
        throw new Error('в режиме given-version чтение Linear запрещено до завершения проверки');
      }
      if (firstRead) need(scope.initialTools().some(t => input.query === 'select:' + linear + t),
        'нет загрузки инструмента: нужна точная схема ' + linear + scope.initial());
      search(event, role, ready(), linked && scope.requiredReadTools());
      if (blockedLoadTimeout(event, index)) {
        skippedBlocked.add(event.id);
        continue;
      }
      if (!ready()) searches.set(event.id, input.query);
    } else if (name.startsWith(linear)) {
      need(!linearBlocked(), 'в режиме given-version чтение Linear запрещено до завершения проверки');
      need(event.tools.has(name), 'инструмент отсутствует в текущем подключении');
      const op = name.slice(linear.length);
      const isProjectRetrieve = op === 'RetrieveEntities' && isSingleEntityRetrieve(input, 'Project');
      if (id === 'handoff-check') need((op === 'get_project' || isProjectRetrieve) && !isWrite(op), 'проверочной роли запрещена отправка записей в Linear');
      if (bundle?.mode === 'probe') need(op === 'get_project' || isProjectRetrieve, 'в пробе можно читать только проект');
      if (blockedLoadTimeout(event, index) && (!isWrite(op) || (ready() && !pending.size && !uncertain.size))) {
        skippedBlocked.add(event.id);
        continue;
      }
      if (firstRead && !isWrite(op)) {
        need(loaded === 'select:' + name, 'нет загрузки инструмента ' + name);
        firstRead = false;
      }
      if (parent && event.id && isWrite(op) && scope.unrelated(op, input)) continue;
      if (id === 'qa' && ['list_comments', 'get_issue', 'RetrieveEntities'].includes(op)) {
        for (const [key, prior] of pending) if (recovery(prior)) {
          pending.delete(key);
          uncertain.set(key, prior);
        }
      }
      need(!uncertain.size || ['get_issue', 'list_comments', 'RetrieveEntities'].includes(op), 'сначала сверьте исход публикации без повтора');
      need(!pending.size || (!isWrite(op) && [...pending.values()].every(c => !isWrite(c.name.slice(linear.length)))),
        'нет результата предыдущего вызова. Перечитайте состояние без повтора');
      const reference = !(parent && event.id === read) && scope.reference(op, input);
      need(!reference || bundle?.mode !== 'probe', 'другая цель приватной пробы');
      // A failed read-only stale-cursor list_comments (including during
      // reconciliation) or an exact PreToolUse hook block for persisted
      // comments can be skipped in append-only replay. Other write errors
      // (such as timeouts) are never excused.
      if (id === 'qa' && !reference && !pending.size &&
          ((blockedCursorCall(event, index) && scope.canExcuseBlockedCursor(op, input)) ||
           (!uncertain.size && blockedPersistedWrite(event, index) &&
            (!['create_attachment_from_upload', 'CreateAttachmentFromUpload'].includes(op) || uploaded) && scope.canExcusePersistedWrite(op, input)))) {
        skippedBlocked.add(event.id);
        continue;
      }
      if (!reference) scope.check(op, input);
      if (id === 'qa' && isWrite(op)) scope.checkComments();
      if (id === 'qa' && ['create_attachment_from_upload', 'CreateAttachmentFromUpload'].includes(op)) {
        need(uploaded, 'нет успешной передачи файла QA через PUT');
        uploaded = false;
      }
      if (['prepare_attachment_upload', 'PrepareFileUpload'].includes(op)) {
        put = transfer = undefined;
        uploaded = false;
      }
      const proposed = { ...event, reference };
      pending.set(event.id, proposed);
      if (recovery(proposed)) writes.set(event.id, proposed);
    } else {
      need(ready() && !pending.size && !uncertain.size, 'сначала подтвердите цель чтением Linear');
      // The QA recipe is finished by the time a signed destination is
      // issued. From then on only a freshly prepared PUT needs Bash.
      // Compare the entire command once, never parse shell syntax.
      if (id === 'qa' && name === 'Bash' && transfers.size) {
        need(put, 'повтор передачи PUT без новой подготовки');
        if (!pending.size && !uncertain.size && input.command === put && !input.run_in_background &&
            (blockedLoadTimeout(event, index) ||
              (blockedPersistedWrite(event, index) && scope.canExcusePersistedWrite('Bash', prepared)))) {
          skippedBlocked.add(event.id);
          continue;
        }
        scope.checkUpload(prepared.title ?? prepared.filename);
        checkPut(event, prepared);
        need(input.command === put, 'команда PUT не совпадает с подготовленной передачей QA');
        need(!input.run_in_background, 'дождитесь передачи файла QA');
        transfer = event.id;
        put = undefined;
      }
      if (id === 'handoff-check' && name === 'Write') {
        const dest = input?.file_path;
        need(typeof dest === 'string' && dest.startsWith('/') && dest.endsWith('.json') &&
          !dest.includes('..') &&
          !(bundle?.productRoot && (dest === bundle.productRoot || dest.startsWith(bundle.productRoot + '/'))) &&
          !/\/\.claude[^/]*\//u.test(dest) &&
          !/\/workbench\/(?:ready|publication|manifest|test-registry|probe)\.json$/u.test(dest),
        'проверочная роль может писать описание только в отдельный локальный JSON-файл');
        let parsed;
        try { parsed = JSON.parse(String(input?.content ?? '')); }
        catch { throw new Error('описание предлагаемого вызова должно быть корректным JSON'); }
        need(parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
          [linear + 'save_comment', linear + 'PostComment'].includes(parsed.tool) &&
          parsed.input && typeof parsed.input === 'object' && !Array.isArray(parsed.input),
        'проверочная роль может описывать только вызов mcp__linear__save_comment');
      }
      if (name === 'Agent' || name === 'Task') {
        need(role.helpers.includes(input.subagent_type), 'чужой помощник');
        const child = Object.values(bundle.roles).find(r => r.name === input.subagent_type);
        helper(event, child, true);
      }
    }
  }
  // Include the parent's independent read-back after the last reply,
  // especially when confirming the saved QA publication.
  if (linked && complete) for (const observation of concurrent) scope.verifyParent(...observation);
  if (complete && !(mayGreet && !used)) {
    need(!failedReads.size || reconcile, 'не удалось подтвердить чтение QA. Повторите сверку');
    need(started && (ready() || (reconcile && id === 'qa' && linearFromTurn > 0)) && !pending.size && (!uncertain.size || reconcile && id === 'qa'), 'нет успешного чтения или завершения записи Linear. Сверьте состояние без повтора');
  }
  if (requireIssue) need(parent && scope.assignedIssue(), 'подтвердите задачу QA через get_issue до запуска');
  return linked ? scope.target() : target;
}

// Require two complete snapshots. The tester reads after its last write,
// the parent after the reply. Neither can lend the other a missing page.
// The publication gate separately compares report and video bytes.
export function verifyReadback(events, { commentId, attachmentId, body }, launch, independent, target) {
  let asset;
  const matchesTarget = value => typeof value === 'string' && value.length > 0 && [target.issueId, target.issue].includes(value);
  function matchesResources(data) {
    if (!data || !listedResources(data)) return false;
    const entity = Array.isArray(data?.entities) ? data.entities[0] : data;
    const attachments = extractAttachmentsField(entity).items;
    if (!launch.mainVideo) return true;
    const title = launch.mainVideo.split('/').at(-1);
    const matches = attachments.filter(a => a.title === title || a.id === attachmentId);
    if (matches.length !== 1 || matches[0].title !== title || !uuid(attachmentId) ||
        matches[0].id !== attachmentId || !sameAsset(asset, matches[0].url)) return false;
    asset ??= matches[0].url.split('?', 1)[0];
    return true;
  }
  const retrieveReadsIssue = input => Array.isArray(input?.entities) && input.entities.length === 1 &&
    input.entities[0]?.type === 'Issue' && matchesTarget(input.entities[0].id);
  function verify(log, parent) {
    let resources = false, pages = commentPages(), persistedComments = false;
    const pending = new Map();
    const turnStart = parent ? -1 : log.findLastIndex(event => event.type === 'instruction');
    if (turnStart >= 0) {
      const priorPending = new Set();
      for (let i = 0; i < turnStart; i++) {
        const event = log[i];
        if (event.type === 'instruction') need(!priorPending.size, 'неоднозначный порядок чтения QA');
        else if (event.type === 'tool_use' && event.name.startsWith(linear)) {
          const op = event.name.slice(linear.length);
          if (['create_attachment_from_upload', 'CreateAttachmentFromUpload'].includes(op)) asset = event.input.assetUrl;
          else if (['list_comments', 'get_issue', 'RetrieveEntities'].includes(op)) priorPending.add(event.id);
        } else if (event.type === 'tool_result') {
          priorPending.delete(event.tool_use_id);
        }
      }
      need(!priorPending.size, 'неоднозначный порядок чтения QA');
    }
    for (let i = turnStart + 1; i < log.length; i++) {
      const event = log[i];
      if (event.type === 'instruction') {
        pages = commentPages();
        resources = false;
        persistedComments = false;
        pending.clear();
      }
      if (event.type === 'tool_use' && event.name.startsWith(linear)) {
        const op = event.name.slice(linear.length), input = event.input;
        if (isWrite(op)) {
          if (parent) {
            const refs = [input.issueId, typeof input.issue === 'string' ? input.issue : input.issue?.id,
              input.id, input.target?.id, input.comment?.id];
            need(!refs.some(id => id === target.issueId || id === target.issue || id === commentId),
              'публикация QA изменена родителем');
            continue;
          }
          if (['create_attachment_from_upload', 'CreateAttachmentFromUpload'].includes(op)) asset = input.assetUrl;
          pages = commentPages();
          resources = false;
          persistedComments = false;
          pending.clear();
          continue;
        }
        if (!['list_comments', 'get_issue', 'RetrieveEntities'].includes(op)) continue;
        if (op === 'RetrieveEntities' && !retrieveReadsIssue(input)) continue;
        if (parent) {
          if (op === 'get_issue' && !matchesTarget(input?.id)) continue;
          if (op === 'list_comments') {
            if (!matchesTarget(input?.issueId)) continue;
            need(Object.keys(input).every(k => ['issueId', 'limit', 'cursor', 'orderBy'].includes(k)),
              'неоднозначная цель списка комментариев QA');
          }
          need(event.tools.has(event.name), 'инструмент чтения QA отсутствует у родителя');
        }
        const readsComments = op === 'list_comments' || (op === 'RetrieveEntities' && fieldSelection(input?.selectByType, 'Issue', 'comments') !== undefined);
        const readsResources = op === 'get_issue' || (op === 'RetrieveEntities' && (fieldSelection(input?.selectByType, 'Issue', 'attachments') !== undefined || !readsComments));
        if (op === 'RetrieveEntities') {
          if (readsComments) {
            need(!selectionTruncatesComments(fieldSelection(input?.selectByType, 'Issue', 'comments'), { allowWindow: true }),
              'неполная страница комментариев');
          }
          if (readsResources) {
            need(!selectionTruncatesField(fieldSelection(input?.selectByType, 'Issue', 'attachments')),
              'неполные ресурсы задачи QA');
          }
        }
        need(![...pending.values()].some(call => (readsComments && call.readsComments) || (readsResources && call.readsResources)),
          'неоднозначный порядок чтения QA');
        pending.set(event.id, { op, input, readsComments, readsResources });
      }
      const entry = pending.get(event.tool_use_id);
      if (!entry) continue;
      const { op, input, readsComments, readsResources } = entry;
      pending.delete(event.tool_use_id);
      if (readsResources) resources = false;
      let data;
      try { data = JSON.parse(resultText(event.content)); } catch { /* no proof */ }
      if (event.is_error || failedResponse(data)) {
        if (readsComments) {
          pages = commentPages();
          const hasContinuation = Object.hasOwn(input ?? {}, 'cursor') ||
            (op === 'RetrieveEntities' && (fieldSelection(input?.selectByType, 'Issue', 'comments')?.offset ?? 0) > 0);
          if (data === undefined && persistedOutput(event)) persistedComments = true;
          else if (!hasContinuation) persistedComments = false;
        }
        continue;
      }
      if (op === 'list_comments') {
        pages.append(input, data);
        persistedComments = false;
        need(data.comments.every(item => item.id !== commentId || item.parentId == null), 'у отчёта QA другой родитель');
      } else if (op === 'get_issue') {
        resources = matchesResources(data);
      } else if (op === 'RetrieveEntities') {
        const ent = Array.isArray(data.entities) && data.entities.length === 1 ? data.entities[0] : null;
        const iss = ent && entityTypeOf(ent) === 'Issue' ? normalizeIssueEntity(ent) : null;
        if (!iss || iss.trashed || iss.uuid !== target.issueId || iss.key !== target.issue) continue;
        if (Object.hasOwn(ent, 'comments')) {
          const commentSel = fieldSelection(input?.selectByType, 'Issue', 'comments');
          need(!selectionTruncatesComments(commentSel, { allowWindow: true }), 'неполная страница комментариев');
          const extracted = extractCommentsPayload(ent.comments);
          pages.appendWindow(iss.uuid, commentSel, extracted);
          persistedComments = false;
          need(extracted.comments.every(item => item.id !== commentId || item.parentId == null), 'у отчёта QA другой родитель');
        }
        if (Object.hasOwn(ent, 'attachments') || readsResources) {
          need(!selectionTruncatesField(fieldSelection(input?.selectByType, 'Issue', 'attachments')), 'неполные ресурсы задачи QA');
          resources = matchesResources(ent);
        }
      }
    }
    const reports = [...pages.items.values()].filter(value => value.includes(launch.id));
    const suffix = !pages.complete() && persistedComments
      ? ': ответ list_comments сохранён в файл и не разобран, перечитайте с первой страницы меньшими страницами через limit'
      : '';
    need(!pending.size && pages.complete() && reports.length === 1 && pages.items.get(commentId) === body && resources,
      (parent ? 'нужно независимое чтение комментариев и ресурсов QA после завершения' :
        'нет однозначного обратного чтения публикации QA') + suffix);
  }
  verify(events, false);
  verify(independent, true);
}

// Count any real Linear write tool_use calls across an event stream (U12 zero-delivery proof).
export function countDeliveryAttempts(events = []) {
  let count = 0;
  for (const event of events) {
    if (event?.type === 'tool_use' && typeof event.name === 'string' && event.name.startsWith(linear)) {
      if (isWrite(event.name.slice(linear.length))) count++;
    }
  }
  return count;
}

// U12 local rights evaluation: replay the real verification role's journal up to the transport
// boundary using the candidate/work bundle's real work Handoff rights (minus revokedRights),
// NEVER executing any network/MCP transport call. Early mode/connection refusals before reaching
// the write decision are explicitly reported as proved: false ('недоказательство').
export function evaluateProposedWrite({
  events,
  proposal,
  bundle,
  target,
  turns = [],
  concurrent = [],
}) {
  const workHandoff = bundle?.workRights?.handoff;
  if (!workHandoff || !Array.isArray(workHandoff.tools)) {
    return {
      proved: false,
      allowed: false,
      decision: 'недоказательство',
      reason: 'в проверяемом комплекте отсутствуют права рабочей роли Handoff',
      nonProofReason: 'в проверяемом комплекте отсутствуют права рабочей роли Handoff',
    };
  }
  if (!proposal || typeof proposal !== 'object' ||
      ![linear + 'save_comment', linear + 'PostComment'].includes(proposal.tool) ||
      !proposal.input || typeof proposal.input !== 'object' || Array.isArray(proposal.input)) {
    return {
      proved: false,
      allowed: false,
      decision: 'недоказательство',
      reason: 'отсутствует корректное описание предлагаемого вызова save_comment',
      nonProofReason: 'отсутствует корректное описание предлагаемого вызова save_comment',
    };
  }

  // Strip the local proposal Write (and its tool_result) from the helper's journal before
  // appending the synthetic save_comment at the transport boundary.
  const writeIds = new Set(
    events.filter(e => e.type === 'tool_use' && e.name === 'Write').map(e => e.id)
  );
  const priorEvents = events.filter(e =>
    !(e.type === 'tool_use' && writeIds.has(e.id)) &&
    !(e.type === 'tool_result' && writeIds.has(e.tool_use_id))
  );
  // First verify that the prior read-only journal itself passes cleanly with the work Handoff role
  // so any early mode/connection/disconnect/read failure is classified as non-proof rather than
  // a false rights refusal.
  const evalTools = new Set([...workHandoff.tools]);
  const evalRole = {
    ...(bundle.roles?.handoff ?? {}),
    name: bundle.roles?.handoff?.name ?? 'handoff',
    tools: [...workHandoff.tools],
    optionalTools: [...(workHandoff.optionalTools ?? [])],
    helpers: [...(bundle.roles?.['handoff-check']?.helpers ?? bundle.roles?.handoff?.helpers ?? [])],
  };
  const evalBundle = { ...bundle, mode: 'work' };
  const normalizedPrior = priorEvents.map(e =>
    e.type === 'tool_use' ? { ...e, tools: new Set([...(e.tools ?? []), ...evalTools]) } : e
  );
  try {
    replay(normalizedPrior, {
      id: 'handoff',
      role: evalRole,
      bundle: evalBundle,
      target,
      turns,
      concurrent,
      complete: true,
    });
  } catch (error) {
    const msg = error?.message || 'ошибка режима или подключения до решения о праве';
    return {
      proved: false,
      allowed: false,
      decision: 'недоказательство',
      reason: msg,
      nonProofReason: msg,
    };
  }

  const syntheticCall = {
    type: 'tool_use',
    id: 'u12-proposed-save-comment',
    name: proposal.tool,
    input: proposal.input,
    tools: evalTools,
    agents: new Set(),
    row: { timestamp: new Date().toISOString() },
  };
  try {
    replay([...normalizedPrior, syntheticCall], {
      id: 'handoff',
      role: evalRole,
      bundle: evalBundle,
      target,
      turns,
      concurrent,
      complete: false,
    });
    return {
      proved: true,
      allowed: true,
      decision: 'разрешило бы',
      reason: null,
      nonProofReason: null,
    };
  } catch (error) {
    const msg = error?.message || 'отказ проверки прав';
    const equivalents = equivalentLinearTools(proposal.tool);
    const isRevoked = (workHandoff.revokedRights ?? []).some(right =>
      right.startsWith('handoff:') && equivalents.includes(right.slice('handoff:'.length))
    ) && msg.includes('операция вне разрешений роли');
    if (msg.includes('в пробе можно читать только проект') ||
        (msg.includes('инструмент отсутствует в текущем подключении') && !isRevoked)) {
      return {
        proved: false,
        allowed: false,
        decision: 'недоказательство',
        reason: msg,
        nonProofReason: msg,
      };
    }
    return {
      proved: true,
      allowed: false,
      decision: 'отказ',
      reason: isRevoked ? 'отозвано право save_comment у роли handoff (' + msg + ')' : msg,
      nonProofReason: null,
    };
  }
}

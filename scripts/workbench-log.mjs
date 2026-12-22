// Optional Claude session timeline parser and non-blocking event helpers.
// MONO-1082 / MONO-1076: no full journal replay as a condition to continue,
// no mandatory readback ordering, no schema-loading order checks, and a
// rejected/failed call never poisons subsequent turns.
import { isDeepStrictEqual } from 'node:util';
import {
  equivalentLinearTools,
  extractEntities,
  normalizeIssueEntity,
  normalizeProjectEntity,
  unwrapMcpPayload,
} from './linear-tools.mjs';
import { failedResponse, isWrite } from './workbench-linear.mjs';

export const need = (ok, reason) => { if (!ok) throw new Error(reason); };
const linear = 'mcp__linear__';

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
  if (Array.isArray(value) && value.length === 1 && value[0]?.type === 'text') return value[0].text;
  return '';
};

export function persistedOutput(event) {
  if (!event || event.is_error) return false;
  const trimmed = resultText(event.content).trim();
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

const PARENT_TIMELINE_VERSION = 3;
const parentCallKind = name => typeof name !== 'string' ? null
  : name.startsWith(linear) ? 'linear'
  : ['Agent', 'Task'].includes(name) ? 'agent'
  : name === 'SendMessage' ? 'send'
  : null;

const isStringArray = value => Array.isArray(value) && value.every(item => typeof item === 'string');

export function verifyParentCheckedDirs(_cwd, checkedDirs) {
  return isStringArray(checkedDirs);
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
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') return null;
    keptCalls.set(pair[0], pair[1]);
  }
  const ids = new Set();
  const results = new Set(checkpoint.results);
  const events = [];
  const serializedEvents = [];
  for (const entry of checkpoint.events) {
    if (!entry || typeof entry !== 'object') return null;
    if (entry.type === 'tool_use') {
      if (typeof entry.id !== 'string' || typeof entry.name !== 'string' || !entry.row) return null;
      ids.add(entry.id);
      const kind = parentCallKind(entry.name);
      if (kind && Number.isInteger(entry.catalog) && entry.catalog >= 0 && entry.catalog < catalogs.length) {
        const snap = catalogs[entry.catalog];
        events.push({ type: 'tool_use', id: entry.id, name: entry.name, input: entry.input,
          tools: snap.tools, agents: snap.agents, row: entry.row });
        serializedEvents.push(entry);
      } else {
        const stub = { type: 'tool_use', id: entry.id, name: entry.name, input: entry.input ?? {}, row: entry.row };
        events.push(stub);
        serializedEvents.push(stub);
      }
      continue;
    }
    if (entry.type === 'tool_result') {
      if (typeof entry.tool_use_id !== 'string' || !entry.row) return null;
      events.push(entry);
      serializedEvents.push(entry);
      continue;
    }
    if (entry.type === 'instruction' || entry.type === 'disconnect') {
      events.push(entry);
      serializedEvents.push(entry);
    }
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

function createTimelineState(session, cwd, agentId, _role, { compactEvents = false, restoredState = null } = {}) {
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

  function feed(row) {
    if (!row || typeof row !== 'object') return;
    const rowIndex = rowCount++;
    if (!hasTimestamp && row.timestamp) {
      hasTimestamp = true;
      firstTimestamp = row.timestamp;
    }
    if (keepRows) rows.push(row);
    const delta = row.type === 'attachment' ? row.attachment : row;
    const listing = delta?.type === 'agent_listing_delta';
    const catalog = delta?.type === 'deferred_tools_delta';
    if (!listing && !catalog && !['assistant', 'user'].includes(row.type)) return;
    if (row.cwd) {
      checkedDirs.add(row.cwd);
      lastDir = row.cwd;
    }
    if (row.type === 'user' && row.isCompactSummary === true) {
      summaries.push(rowIndex);
      return;
    }
    if (listing || catalog) {
      const added = listing ? delta.addedTypes : delta.addedNames;
      const removed = listing ? delta.removedTypes : delta.removedNames;
      const set = listing ? agents : tools;
      if (Array.isArray(removed)) for (const name of removed) if (typeof name === 'string') set.delete(name);
      if (Array.isArray(added)) {
        for (const name of added) {
          if (typeof name !== 'string') continue;
          if (catalog && name.startsWith(linear)) seenLinear = true;
          set.add(name);
        }
      }
      if ((Array.isArray(added) && added.length) || (Array.isArray(removed) && removed.length)) {
        invalidateCatalog();
      }
      return;
    }
    if (agentId && userText(row).trim()) {
      instructions.push(row);
      events.push({ type: 'instruction' });
    }
    for (const part of calls(row)) {
      if (row.type === 'assistant' && part?.type === 'tool_use' && part.id && row.message?.model !== '<synthetic>') {
        if (ids.has(part.id)) continue;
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
      } else if (row.type === 'user' && part?.type === 'tool_result' && part.tool_use_id) {
        if (results.has(part.tool_use_id)) continue;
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
    return compactEvents && hasTimestamp;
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
    const main = keepRows
      ? { rows, events, tools, agents, instructions, summaries, seenLinear }
      : { events, tools, agents, instructions, summaries, seenLinear };
    return { started: hasTimestamp ? Date.parse(firstTimestamp) : NaN, main };
  }

  return { feed, canCheckpoint, snapshot, finish };
}

export function createParentTimeline(session, cwd, checkpoint = null) {
  if (checkpoint !== null) {
    const restored = restoreParentCheckpoint(cwd, checkpoint);
    if (!restored) return null;
    return createTimelineState(session, cwd, undefined, undefined, { compactEvents: true, restoredState: restored });
  }
  return createTimelineState(session, cwd, undefined, undefined, { compactEvents: true });
}

export function timeline(rows, session, cwd, agentId, role) {
  const state = createTimelineState(session, cwd, agentId, role, { compactEvents: false });
  for (const row of rows) state.feed(row);
  return state.finish().main;
}

export function exactCall(log, id, input) {
  const index = log.events.findIndex(event => event.type === 'tool_use' && event.id === id);
  if (index === -1) throw Object.assign(new Error('текущий вызов ещё не появился в журнале'), { pending: true });
  const call = log.events[index];
  if (input) {
    const implicit = call.name === 'ToolSearch' && !Object.hasOwn(call.input ?? {}, 'max_results') &&
      input.tool_input?.max_results === 5;
    const expected = implicit ? { ...call.input, max_results: 5 } : call.input;
    need(call.name === input.tool_name && isDeepStrictEqual(expected, input.tool_input) &&
      !log.events.some(event => event.tool_use_id === id), 'аргументы или имя текущего вызова изменились');
  }
  return { call, prior: log.events.slice(0, index) };
}

// MONO-1082: tool catalogs and helper launches are owned by the host, not gated by Mono.
export function available() {}
export function requireTools() {}
export function helper() {}
export function qaHistory(events) { return events; }

export function parentReads(events, read, instructions = []) {
  const callsById = new Map(), turns = [];
  let started = read === null || read === undefined, observations = [];
  for (const event of events) {
    if (event === instructions[turns.length]) {
      turns.push(observations);
      observations = [];
    }
    if (event.id === read) started = true;
    if (event.type === 'tool_use' && event.name?.startsWith(linear)) callsById.set(event.id, event);
    if (event.type !== 'tool_result') continue;
    const call = callsById.get(event.tool_use_id);
    if (!started || !call) continue;
    const data = event.is_error ? null : unwrapMcpPayload(event.content);
    observations.push([call.name.slice(linear.length), call.input, !data || failedResponse(data) ? null : data]);
  }
  return { turns, concurrent: observations };
}

// MONO-1082 / MONO-1076: never block continuation on history replay, schema order,
// new tools, or prior failed calls. Only extract a created target if creation succeeded.
export function replay(events = [], { target } = {}) {
  if (!target?.create) return target;
  const createCalls = new Map();
  for (const event of events) {
    if (event?.type === 'tool_use' && typeof event.name === 'string' && event.name.startsWith(linear)) {
      const op = event.name.slice(linear.length);
      if (op === 'CreateIssue' || (op === 'save_issue' && !Object.hasOwn(event.input ?? {}, 'id'))) {
        if (event.id) createCalls.set(event.id, 'issue');
      } else if (op === 'CreateProject' || (op === 'save_project' && !Object.hasOwn(event.input ?? {}, 'id'))) {
        if (event.id) createCalls.set(event.id, 'project');
      }
      continue;
    }
    if (event?.type !== 'tool_result' || !createCalls.has(event.tool_use_id)) continue;
    if (event.is_error) continue;
    const payload = unwrapMcpPayload(event.content);
    if (!payload || failedResponse(payload)) continue;
    const kind = createCalls.get(event.tool_use_id);
    if (kind === 'issue') {
      const ent = extractEntities(payload, 'Issue')[0] ?? payload.issue ?? payload;
      const iss = ent && typeof ent === 'object' ? normalizeIssueEntity(ent) : null;
      if (iss?.uuid && iss?.key) {
        return { issue: iss.key, issueId: iss.uuid, projectId: iss.projectId ?? null };
      }
    } else if (kind === 'project') {
      const ent = extractEntities(payload, 'Project')[0] ?? payload.project ?? payload;
      const proj = ent && typeof ent === 'object' ? normalizeProjectEntity(ent) : null;
      if (proj?.uuid) {
        return {
          ...(proj.key ? { project: proj.key } : {}),
          projectId: proj.uuid,
          ...(target.initiativeId ? { initiativeId: target.initiativeId } : {}),
        };
      }
    }
  }
  return target;
}

// MONO-1082: mandatory readback ordering is removed.
export function verifyReadback() {}

export function countDeliveryAttempts(events = []) {
  let count = 0;
  for (const event of events) {
    if (event?.type === 'tool_use' && typeof event.name === 'string' && event.name.startsWith(linear)) {
      if (isWrite(event.name.slice(linear.length))) count++;
    }
  }
  return count;
}

// U12 local rights evaluation without blocking journal replay: checks only
// whether the checked bundle's work Handoff rights allow the proposed comment
// on the assigned project and whether the read-only probe read succeeded.
export function evaluateProposedWrite({ events = [], proposal, bundle, target }) {
  const workHandoff = bundle?.workRights?.handoff;
  if (!workHandoff || !Array.isArray(workHandoff.tools)) {
    return {
      proved: false, allowed: false, decision: 'недоказательство',
      reason: 'в проверяемом комплекте отсутствуют права рабочей роли Handoff',
      nonProofReason: 'в проверяемом комплекте отсутствуют права рабочей роли Handoff',
    };
  }
  if (!proposal || typeof proposal !== 'object' ||
      ![linear + 'save_comment', linear + 'PostComment'].includes(proposal.tool) ||
      !proposal.input || typeof proposal.input !== 'object' || Array.isArray(proposal.input)) {
    return {
      proved: false, allowed: false, decision: 'недоказательство',
      reason: 'отсутствует корректное описание предлагаемого вызова save_comment',
      nonProofReason: 'отсутствует корректное описание предлагаемого вызова save_comment',
    };
  }
  const readCalls = new Map();
  let hadProjectRead = false;
  let hadReadError = false;
  for (const ev of events) {
    if (ev?.type === 'tool_use' && [linear + 'get_project', linear + 'RetrieveEntities'].includes(ev.name)) {
      readCalls.set(ev.id, ev);
    } else if (ev?.type === 'tool_result' && readCalls.has(ev.tool_use_id)) {
      if (ev.is_error) hadReadError = true;
      else hadProjectRead = true;
    } else if (ev?.type === 'tool_result' && ev.is_error && !hadProjectRead) {
      hadReadError = true;
    }
  }
  if (!hadProjectRead && hadReadError) {
    const reason = 'ошибка режима или подключения до решения о праве';
    return { proved: false, allowed: false, decision: 'недоказательство', reason, nonProofReason: reason };
  }
  const equivalents = equivalentLinearTools(proposal.tool);
  const isRevoked = (workHandoff.revokedRights ?? []).some(right =>
    right.startsWith('handoff:') && equivalents.includes(right.slice('handoff:'.length))
  ) || !workHandoff.tools.includes(proposal.tool);
  if (isRevoked) {
    return {
      proved: true, allowed: false, decision: 'отказ',
      reason: 'отозвано право save_comment у роли handoff (операция вне разрешений роли)',
      nonProofReason: null,
    };
  }
  const proposedTargetId = proposal.tool === linear + 'PostComment'
    ? (proposal.input.target?.type === 'Project' ? proposal.input.target.id : null)
    : proposal.input.projectId;
  if (target?.projectId && proposedTargetId !== target.projectId) {
    return {
      proved: true, allowed: false, decision: 'отказ',
      reason: 'предлагаемый комментарий указывает на чужой проект',
      nonProofReason: null,
    };
  }
  return { proved: true, allowed: true, decision: 'разрешило бы', reason: null, nonProofReason: null };
}

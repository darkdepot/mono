#!/usr/bin/env node
// MONO-522 (U8, U13): the polish task of a package with a mockup and the switch of the new tester rules.
// One rule decides both questions: does `mono:review handoff` require the polish task, and does the host
// write `kind` into a task's expectations. Packages first recorded before the release moment keep the old
// rules until a repair adds the polish task; nothing here guesses from dates of other records.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { approvalBlocks, readCommentDump, POLISH_RULES_DEFAULT_SINCE, recordTime } from './idea-gate.mjs';
import { entityTypeOf, normalizeProjectEntity, unwrapSingleEntity } from './linear-tools.mjs';
import { isMain } from './runtime.mjs';
import { readGateConfig } from './settings.mjs';
import { qaRecipeSource } from './qa-recipe.mjs';

export const POLISH_LABEL = 'Доводка';
export const POLISH_REASON = 'доводка';
const STAGE_LABEL = 'Этап';
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = code => { throw Object.assign(new Error(code), { code }); };

// An exact UTC instant, never a day: a package recorded the same day but earlier stays on the old rules.
export function instant(value) {
  if (typeof value !== 'string' || !ISO.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19) ? time : NaN;
}
// MONO-529 (review 3): record, comment and start times are read like the shared dump reader (Z or an offset such as
// +00:00); only the release moment `since` stays an exact Z instant.
const stamp = recordTime;

export function validatePolishGate(config) {
  if (config === undefined) return;
  if (!object(config) || Object.keys(config).some(key => key !== 'since')) throw new Error('polishGate must contain only since');
  if ('since' in config && !Number.isFinite(instant(config.since)))
    throw Object.assign(new Error('polishGate.since must be an exact UTC instant (YYYY-MM-DDTHH:MM:SSZ)'), { code: 'bad-since' });
}

// The product may override the release moment; without one the pack's moment applies (null before the release sets
// it: nothing switches on). `fallback` lets tests cover both states whatever the release wrote into the constant.
export function polishSince(config = {}, fallback = POLISH_RULES_DEFAULT_SINCE) {
  validatePolishGate(config.polishGate);
  return config.polishGate?.since ?? fallback;
}

function header(body, marker) {
  const lines = approvalBlocks(body, true).filter(block => block.fenced && block.info === 'text')
    .flatMap(block => block.content.split(/\r?\n/)).map(line => line.trim()).filter(line => line.startsWith(marker + ' '));
  if (lines.length !== 1) return null;
  const fields = {};
  for (const token of lines[0].slice(marker.length + 1).split(' ')) {
    const match = token.match(/^([^=]+)=(.+)$/);
    if (!match || Object.hasOwn(fields, match[1])) fail('bad-record');
    fields[match[1]] = match[2];
  }
  return fields;
}

function recordBody(body) {
  const fences = approvalBlocks(body, true).filter(block => block.fenced && block.info === 'mono-package');
  if (fences.length !== 1) fail('bad-record');
  const lines = fences[0].content.split(/\r?\n/);
  const section = name => {
    const start = lines.findIndex(line => line.trim() === `## ${name}`);
    if (start < 0) return [];
    const end = lines.findIndex((line, index) => index > start && /^## /.test(line));
    return lines.slice(start + 1, end < 0 ? undefined : end);
  };
  const tasks = section('Задачи').map(line => line.match(/^- (T\d+)\. (.+?); причина: ([^;]+); зависит от: ([^;]+)(?:;|$)/))
    .filter(Boolean).map(([, id, title, reason, deps]) => ({ id, title, reason: reason.trim(), deps: deps.match(/T\d+/g) ?? [] }));
  // A task line outside the template is not guessed: without parsed lines an old package stays old, a new one lacks polish.
  if (new Set(tasks.map(task => task.id)).size !== tasks.length) fail('bad-record');
  const design = section('Входы').find(line => /^- Дизайн:/.test(line));
  // The record's fingerprint as record.md defines it: the fence lines, each with LF; a start binds it by sha256.
  const hash = crypto.createHash('sha256').update(fences[0].content.replace(/\r$/gm, '') + '\n').digest('hex');
  return { tasks, hash, mockup: Boolean(design) && !/^- Дизайн:\s*нет(?!\p{L})/u.test(design) };
}

// Every `mono-package: recorded` comment of the project, by comment id.
export function packageRecords(comments) {
  const records = new Map();
  for (const comment of comments) {
    const fields = header(comment.body, 'mono-package: recorded');
    if (!fields) continue;
    const version = Number(fields.version);
    if (!Number.isInteger(version) || version < 1 || !fields.previous || (version === 1) !== (fields.previous === 'none')) fail('bad-record');
    records.set(comment.id, { id: comment.id, createdAt: comment.createdAt, version, previous: fields.previous, class: fields.class ?? null,
      headerSha: fields.sha256 ?? null, ...recordBody(comment.body) });
  }
  return records;
}

const hasPolish = record => record.tasks.some(task => task.reason === POLISH_REASON);
function chainOf(records, current) {
  const chain = [current];
  for (let record = current; record.previous !== 'none';) {
    const previous = records.get(record.previous);
    if (!previous || previous.version !== record.version - 1 || chain.includes(previous)) fail('bad-record');
    chain.push(record = previous);
  }
  return chain;
}

// The rules of a package: `old` without a record (legacy package), without a mockup, or first recorded before the
// release moment and never repaired with a polish task; `new` otherwise. `current` defaults to the latest record.
// MONO-529 (finding 7): a product without a connected tester (`tester: false`: no `qa` recipe in its config and no
// registry record) never gets the polish task: nothing could close it.
export function packageRules({ comments, since, current, tester = true }) {
  const records = packageRecords(comments);
  if (!records.size) return { rules: 'old', code: 'legacy-package', record: null };
  const latest = [...records.values()].sort((a, b) => stamp(b.createdAt) - stamp(a.createdAt));
  const record = current ? records.get(current) : latest[0];
  if (!record) fail('bad-record');
  const chain = chainOf(records, record), first = chain.at(-1);
  const sinceMs = since == null ? NaN : instant(since);
  if (since != null && !Number.isFinite(sinceMs)) fail('bad-since');
  const firstAt = stamp(first.createdAt);
  if (!Number.isFinite(firstAt)) fail('bad-record');
  // Only a polish task recorded at or after the release counts: an earlier record never switches rules on.
  const repaired = Number.isFinite(sinceMs) && chain.some(entry => hasPolish(entry) && stamp(entry.createdAt) >= sinceMs);
  const after = Number.isFinite(sinceMs) && firstAt >= sinceMs;
  // Before the release sets the moment (null) nothing switches on, a polish task in a package included.
  const rules = Number.isFinite(sinceMs) && tester && record.mockup && (after || repaired) ? 'new' : 'old';
  const code = !Number.isFinite(sinceMs) ? 'not-released' : !tester ? 'no-tester' : !record.mockup ? 'no-mockup' : repaired ? 'polish-in-package'
    : after ? 'recorded-after-release' : 'recorded-before-release';
  return { rules, code, record: record.id, version: record.version, first: first.id, firstCreatedAt: first.createdAt, tasks: record.tasks,
    chain: chain.map(entry => entry.id) };
}

// `mono:review handoff` for the polish task. `issues` is the fresh Linear read of the project's issues
// ({identifier, labels:[name], statusType, blockedBy:[identifier]}); on the new rules it is required.
export function checkPolishPackage({ comments, since, issues, tester = true }) {
  const rules = packageRules({ comments, since, tester });
  const result = (ok, code, extra = {}) => ({ ok, code, rules: rules.rules, record: rules.record, ...extra });
  if (rules.rules === 'old') return result(true, rules.code);
  const polish = rules.tasks.filter(task => task.reason === POLISH_REASON);
  // The polish task is apart from the implementation tasks it waits for.
  const implementation = rules.tasks.filter(task => task.reason !== POLISH_REASON);
  const extra = { implementation: implementation.length, polish: polish[0]?.id ?? null };
  if (polish.length !== 1) return result(false, polish.length ? 'polish-duplicate' : 'polish-missing', extra);
  if (rules.tasks.at(-1) !== polish[0]) return result(false, 'polish-not-last', extra);
  if (!implementation.every(task => polish[0].deps.includes(task.id))) return result(false, 'polish-not-blocked', extra);
  if (issues === undefined) return result(false, 'issues-missing', extra);
  {
    const keys = issues.map(issue => issue.identifier);
    if (new Set(keys).size !== keys.length) return result(false, 'issues-duplicate', extra);
    const live = issues.filter(issue => !['canceled', 'duplicate'].includes(issue.statusType) && !issue.labels.includes(STAGE_LABEL));
    const labelled = live.filter(issue => issue.labels.includes(POLISH_LABEL));
    if (labelled.length !== 1) return result(false, labelled.length ? 'polish-duplicate' : 'polish-label-missing', extra);
    const others = live.filter(issue => issue !== labelled[0]);
    // MONO-529 (finding 14): the read covers every task of the package; a dump without one cannot prove the polish
    // task waits for it.
    if (others.length < implementation.length) return result(false, 'tasks-missing', { ...extra, read: others.length });
    // Once a version of this record chain is started (a class 1-2 repair keeps that start), the start names the issue of
    // its tasks: each task of this version it names must be in the read, the polish one being the labelled issue
    // (before any start the count above is the check).
    const records = packageRecords(comments);
    const mapping = startsOf(comments).filter(entry => rules.chain.includes(entry.fields.record))
      .map(entry => completeStart(entry.comment, entry.fields, records.get(entry.fields.record))).find(Boolean);
    if (mapping) {
      const missing = rules.tasks.filter(task => mapping.has(task.id) && !live.some(issue => issue.identifier === mapping.get(task.id))).map(task => task.id);
      if (missing.length) return result(false, 'tasks-missing', { ...extra, missing });
      if (mapping.has(polish[0].id) && mapping.get(polish[0].id) !== labelled[0].identifier) return result(false, 'polish-label-missing', extra);
    }
    if (!others.every(issue => labelled[0].blockedBy.includes(issue.identifier))) return result(false, 'polish-not-blocked', extra);
    extra.issue = labelled[0].identifier;
  }
  return result(true, 'pass', extra);
}

// Does the host write `kind` into this task's expectations? Project membership comes from the fresh Linear read of
// the task (`projectId`), never from the tester state. A project task: the effective start names a package version
// with the polish task. A task without a project: its start was approved at or after the release moment.
// MONO-529 (finding 14): only a complete start record counts: project, record, the record's sha256, the issue of every
// task of that record, by owner or orchestrator, and exactly one approval_status=approved in its block. An incomplete
// one is refused (`start-incomplete`), never read as a start.
const KEY = /^[A-Z][A-Z0-9]*-\d+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Returns the task → issue map of a complete start, or null.
function completeStart(comment, fields, record) {
  if (!record) return null;
  const block = approvalBlocks(comment.body, true).filter(entry => entry.fenced && entry.info === 'text')
    .find(entry => entry.content.split(/\r?\n/).some(line => line.trim().startsWith('mono-package: start ')));
  const lines = block.content.split(/\r?\n/).map(line => line.trim());
  const approvals = lines.filter(line => line.startsWith('approval_status'));
  const pairs = (fields.issues ?? '').split(',').map(pair => pair.split(':'));
  const tasks = pairs.map(([task]) => task), keys = pairs.map(([, key]) => key);
  // MONO-529 (review 3): the start's sha256 is the record's body hash and the one its header names (record.md requires it).
  const complete = typeof fields.project === 'string' && fields.project.trim().length > 0 && fields.sha256 === record.hash
    && record.headerSha === fields.sha256
    && UUID.test(fields.research ?? '')
    && ['owner', 'orchestrator', 'idea'].includes(fields.by)
    && (fields.by !== 'idea' || /^[A-Za-z0-9-]+$/.test(fields.idea ?? ''))
    && approvals.length === 1 && approvals[0] === 'approval_status=approved'
    && pairs.every(pair => pair.length === 2 && /^T\d+$/.test(pair[0]) && KEY.test(pair[1]))
    && new Set(tasks).size === tasks.length && new Set(keys).size === keys.length
    && tasks.length > 0 && tasks.every(id => record.tasks.some(task => task.id === id));
  return complete ? new Map(pairs) : null;
}
const startsOf = comments => comments.map(comment => ({ comment, fields: header(comment.body, 'mono-package: start') }))
  .filter(entry => entry.fields).sort((a, b) => stamp(b.comment.createdAt) - stamp(a.comment.createdAt));
export function kindEnabled({ projectId, comments = [], startedAt, since, tester = true }) {
  const sinceMs = since == null ? NaN : instant(since);
  if (!Number.isFinite(sinceMs)) return { kind: false, code: 'not-released' };
  if (!tester) return { kind: false, code: 'no-tester' };
  if (!projectId) {
    const at = stamp(startedAt);
    return { kind: Number.isFinite(sinceMs) && Number.isFinite(at) && at >= sinceMs, code: 'issue-only' };
  }
  const starts = startsOf(comments);
  if (!starts.length) return { kind: false, code: 'no-start' };
  const records = packageRecords(comments), record = records.get(starts[0].fields.record);
  if (!record) return { kind: false, code: 'start-without-record' };
  // A class 3 repair recorded after the start replaces it: no kind until the new version is started.
  const startAt = stamp(starts[0].comment.createdAt);
  if ([...records.values()].some(later => later.version > record.version && later.class === '3' && stamp(later.createdAt) > startAt))
    return { kind: false, code: 'start-superseded', record: record.id };
  // A record that cannot switch kind on keeps the old rules whatever its start looks like (a legacy start is not refused).
  const released = stamp(record.createdAt) >= sinceMs;
  if (!hasPolish(record) || !released) return { kind: false, code: !hasPolish(record) ? 'start-without-polish' : 'recorded-before-release', record: record.id };
  // The start belongs to the project of the freshly read task when its id is known (the dump's project.json).
  if (!completeStart(starts[0].comment, starts[0].fields, record) || (UUID.test(projectId) && starts[0].fields.project !== projectId))
    return { kind: false, code: 'start-incomplete', record: record.id };
  return { kind: true, code: 'start-names-polish', record: record.id };
}

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
// The project id of a dump with project.json (as `route` writes it); without it the project is only known to exist.
// MONO-529: `kind --dump` needs it, so the start is bound to this very project.
const projectOf = dump => {
  let id;
  try {
    const raw = readJson(path.join(dump, 'project.json'));
    const ent = unwrapSingleEntity(raw, 'Project');
    const proj = normalizeProjectEntity(ent);
    if (proj && !proj.trashed && (!entityTypeOf(proj.raw) || entityTypeOf(proj.raw) === 'Project')) id = proj.uuid;
  } catch {}
  if (!UUID.test(id ?? '')) fail('project-missing');
  return id;
};
function unwrapIssueList(raw) {
  if (Array.isArray(raw)) {
    return raw.flatMap(entry => object(entry) && Array.isArray(entry.entities) ? entry.entities : [entry]);
  }
  if (object(raw) && Array.isArray(raw.entities)) return raw.entities;
  if (object(raw) && Array.isArray(raw.issues)) return raw.issues;
  return [];
}
export function extractBlockedBy(issue) {
  if (Array.isArray(issue?.blockedBy)) {
    return issue.blockedBy.map(entry => typeof entry === 'string' ? entry : entry?.identifier ?? entry?.id).filter(Boolean);
  }
  if (Array.isArray(issue?.relations?.blockedBy)) {
    return issue.relations.blockedBy.map(entry => typeof entry === 'string' ? entry : entry?.identifier ?? entry?.id).filter(Boolean);
  }
  const relList = Array.isArray(issue?.relations) ? issue.relations
    : (Array.isArray(issue?.relations?.items) ? issue.relations.items : null);
  if (relList) {
    return relList
      .filter(rel => object(rel) && (
        (rel.relationType === 'blockedBy' && rel.direction !== 'outbound') ||
        (rel.relationType === 'blocks' && rel.direction === 'inbound')
      ))
      .map(rel => typeof rel.issue === 'string' ? rel.issue : (rel.issue?.identifier ?? rel.issue?.id))
      .filter(Boolean);
  }
  return [];
}
export function issueRows(raw) {
  return unwrapIssueList(raw).map(issue => {
    if (!object(issue) || issue.trashed === true || (entityTypeOf(issue) && entityTypeOf(issue) !== 'Issue')) fail('bad-record');
    const labelList = Array.isArray(issue.labels) ? issue.labels
      : (Array.isArray(issue.labels?.items) ? issue.labels.items : []);
    return {
      identifier: issue.identifier ?? issue.id,
      statusType: issue.statusType ?? issue.status?.type ?? null,
      labels: labelList.map(label => typeof label === 'string' ? label : label?.name).filter(Boolean),
      blockedBy: extractBlockedBy(issue),
    };
  });
}

if (isMain(import.meta.url)) {
  const [command, ...argv] = process.argv.slice(2), args = {};
  for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, '')] = argv[i + 1];
  try {
    if (!['check', 'kind'].includes(command)) throw new Error('usage: polish-gate.mjs check --dump DIR --config CONFIG | kind --config CONFIG (--dump DIR | --started ISO)\n'
      + 'check: comments-N.json pages of the project (as idea-gate route) and optional issues.json (identifier, labels, statusType, blockedBy).\n'
      + 'kind: --dump of the project of the freshly read task; a task without a project passes --started with its start approval time.');
    if (command === 'check' && !args.dump) throw new Error('check needs --dump');
    // MONO-532 (U9): a recipe the pack wrote into the choices file connects the tester here too.
    const config = readGateConfig(args.config), since = polishSince(config);
    // MONO-529 (finding 7): the polish task needs a connected tester (a `qa` recipe or a registry record).
    const tester = Boolean(qaRecipeSource(config));
    const comments = args.dump ? readCommentDump(args.dump) : [];
    const result = command === 'check'
      ? checkPolishPackage({ comments, since, tester, issues: args.dump && fs.existsSync(path.join(args.dump, 'issues.json')) ? issueRows(readJson(path.join(args.dump, 'issues.json'))) : undefined })
      : kindEnabled({ projectId: args.dump ? projectOf(args.dump) : null, comments, startedAt: args.started, since, tester });
    console.log(JSON.stringify(result));
    // A start naming a record that is not in the dump is as unusable as an incomplete one (MONO-529 review 3).
    process.exitCode = (command === 'check' && !result.ok) || ['start-incomplete', 'start-without-record'].includes(result.code) ? 1 : 0;
  } catch (error) { console.error(`polish-gate: ${error.code ?? error.message}`); process.exitCode = 1; }
}

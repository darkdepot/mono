#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { text, elided } from './linear-readback.mjs';
import {
  entityTypeOf,
  extractCommentsPayload,
  normalizeDocumentEntity,
  normalizeInitiativeEntity,
  normalizeProjectEntity,
} from './linear-tools.mjs';
import { digest, isMain } from './runtime.mjs';
import { CHAT_HOSTS, noSettingsFile, packDefaults, readConfigFile as readSettingsFile, readSettings, roleRoute } from './settings.mjs';
import { launchConfig } from './model-profiles.mjs';
import { designArtifactNames, designArtifactFingerprint } from './design-artifacts.mjs';
import { currentProduct, monoHome, productFolder } from './mono-home.mjs';
import { packInstalled } from './decision-storage.mjs';
import { sameIssueNumber } from './workbench-linear.mjs';

// Pack defaults stand in for product settings only without an installed pack and without settings under either name.
const noProductSettings = file => noSettingsFile(file) && !packInstalled();
const readConfigFile = file => noProductSettings(file) ? {} : readSettingsFile(file);
// MONO-545 (U2): the rule dates live in the pack's defaults file (`rules` in scripts/settings-defaults.json).
const RULES = packDefaults().rules;
export const IDEA_GATE_DEFAULT_SINCE = RULES.ideaSince;
export const RESEARCH_GATE_DEFAULT_SINCE = RULES.researchSince;
// Entry and all record writers activate together; no product override (U14).
const DESIGN_ROUTE_ENABLED = true;
const designHome = () => path.join(monoHome(), 'design');
const DEFAULT_HEADINGS = {
  ru: { what: 'Что', why: 'Зачем', outcome: 'Образ результата', inScope: 'Что входит', outOfScope: 'Что не входит', unknowns: 'Неизвестные' },
  en: { what: 'What', why: 'Why', outcome: 'Target outcome', inScope: 'In scope', outOfScope: 'Out of scope', unknowns: 'Unknowns' },
};
const REQUIRED_KEYS = ['what', 'why', 'outcome'];
const BODY_KEYS = ['what', 'why', 'outcome', 'inScope', 'outOfScope'];
const KEYS = ['what', 'why', 'outcome', 'inScope', 'outOfScope', 'unknowns'];
const PROJECT_KEY = /^P-[A-Z0-9]+-\d+$/;
const PROJECT_URL = /^https:\/\/linear\.app\/[^/\s]+\/project\/\S+$/;
const PROJECT_CARD = /<project((?:[ \t]+[\w-]+="[^"<>\r\n]*")+)[ \t]*(?:\/[ \t]*>|>[^<>\r\n]*<\/project>)/y;
const sha256 = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function fail(code, detail = null) {
  throw Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code, ...(detail ? { detail } : {}) });
}

function date(value, cutoff = false) {
  if (typeof value !== 'string' || !(cutoff ? /^\d{4}-\d{2}-\d{2}$/ : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/).test(value)) return NaN;
  const day = value.slice(0, 10), time = Date.parse(day);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== day) return NaN;
  if (!cutoff && (Number(value.slice(11, 13)) > 23 || Number(value.slice(14, 16)) > 59 || Number(value.slice(17, 19)) > 59)) return NaN;
  return Date.parse(value);
}
// The time of a dumped record (Z or an offset), as the dump reader accepts it.
export const recordTime = value => date(value);

const RESOLVED_DICTIONARIES = new WeakSet();

function fallbackHeadings(language) {
  return DEFAULT_HEADINGS[language === 'English' || language === 'en' ? 'en' : 'ru'];
}

function headingDictionary(headings = 'ru', fallbackLanguage) {
  if (RESOLVED_DICTIONARIES.has(headings)) return headings;
  if (typeof headings === 'string') {
    const language = { Russian: 'ru', English: 'en' }[headings] ?? headings;
    const dictionary = DEFAULT_HEADINGS[language];
    if (!dictionary) fail('read-failed');
    return dictionary;
  }
  if (!object(headings)) fail('read-failed');
  const ownKeys = Object.keys(headings);
  if (ownKeys.some(key => !KEYS.includes(key)) || REQUIRED_KEYS.some(key => !Object.hasOwn(headings, key))) fail('read-failed');
  if (ownKeys.some(key => typeof headings[key] !== 'string' || !headings[key] || headings[key] !== headings[key].trim() || /[\r\n]/.test(headings[key])) ||
      new Set(ownKeys.map(key => headings[key])).size !== ownKeys.length) fail('read-failed');
  const ownValues = new Set(ownKeys.map(key => headings[key]));
  const dictionary = { ...headings };
  for (const [key, value] of Object.entries(fallbackHeadings(fallbackLanguage))) {
    if (!Object.hasOwn(dictionary, key) && !ownValues.has(value)) dictionary[key] = value;
  }
  RESOLVED_DICTIONARIES.add(dictionary);
  return dictionary;
}

export function validateIdeaGate(config, language) {
  if (config === undefined) return;
  if (!object(config) || Object.keys(config).some(key => !['since', 'headings'].includes(key))) throw new Error('ideaGate must contain only since and headings');
  if ('since' in config && !Number.isFinite(date(config.since, true))) throw Object.assign(new Error('ideaGate.since must be a valid YYYY-MM-DD date'), { code: 'bad-since' });
  if ('headings' in config) {
    try {
      if (!object(config.headings)) fail('read-failed');
      headingDictionary(config.headings, language);
    } catch { throw new Error('ideaGate.headings must define distinct headings: required what, why, outcome; optional inScope, outOfScope, unknowns'); }
  }
}

export function validateResearchGate(config) {
  if (config === undefined) return;
  if (!object(config) || Object.keys(config).some(key => key !== 'since')) throw new Error('researchGate must contain only since');
  if ('since' in config && !Number.isFinite(date(config.since, true)))
    throw Object.assign(new Error('researchGate.since must be a valid YYYY-MM-DD date'), { code: 'bad-since' });
}

const START_ISSUE_PAIR = /^[^:\s,]+:([A-Z][A-Z0-9]*-\d+)$/u;
const RECORD_ID = /^[A-Za-z0-9-]+$/;
export function parsePackageStart(body) {
  if (typeof body !== 'string' || !body.includes('mono-package: start')) return null;
  let parsed;
  try { parsed = blocks(body, true); } catch { return null; }
  const lines = parsed.filter(block => block.fenced && (block.info === 'text' || block.info === ''))
    .flatMap(block => block.content.split(/\r?\n/))
    .map(line => line.trim())
    .filter(line => line.startsWith('mono-package: start '));
  if (!lines.length) return null;
  if (lines.length !== 1) fail('bad-record');
  const fields = {};
  for (const token of lines[0].slice('mono-package: start '.length).split(/\s+/).filter(Boolean)) {
    const match = token.match(/^([^=]+)=(.+)$/);
    if (!match || Object.hasOwn(fields, match[1])) fail('bad-record');
    fields[match[1]] = match[2];
  }
  if (!uuid(fields.project) || !['owner', 'orchestrator', 'idea'].includes(fields.by)) fail('bad-record');
  if (fields.idea !== undefined && !RECORD_ID.test(fields.idea)) fail('bad-record');
  const pairs = typeof fields.issues === 'string' ? fields.issues.split(',').filter(Boolean) : [];
  if (!pairs.length || pairs.some(pair => !START_ISSUE_PAIR.test(pair))) fail('bad-record');
  const statuses = [...body.matchAll(/\bapproval_status\s*=\s*([\w-]+)/gu)].map(match => match[1]);
  if (statuses.length !== 1 || statuses[0] !== 'approved') fail('bad-record');
  return fields;
}

export function isDirectIdeaApproval(body) {
  if (typeof body !== 'string' || !body.includes('mono-idea: approved') || body.includes('mono-package: start ') || /\bapproval_status\s*=/.test(body)) return false;
  let parsed;
  try { parsed = blocks(body, true); } catch { return false; }
  return parsed.some(block => block.fenced && (block.info === 'text' || block.info === '') &&
    block.content.split(/\r?\n/).some(line => /^mono-idea: approved project=[a-f0-9-]+ sha256=[a-f0-9]{64} consent=(?:start|defer)$/.test(line.trim())));
}

export function checkResearch({ ideaVerdict, issueContext, project, document, approval, approvalBody,
  comments = [], since = RESEARCH_GATE_DEFAULT_SINCE } = {}) {
  const result = code => ({ ok: ['pass', 'not-required', 'issue-only', 'legacy-before-cutoff'].includes(code),
    code, documentId: document?.id ?? null });
  if (!ideaVerdict?.ok) return result('read-failed');
  if (ideaVerdict.code === 'issue-only')
    return result(!project && !issueContext?.projectId ? 'issue-only' : 'research-other-project');
  if (!Number.isFinite(date(since, true))) return result('bad-since');
  if (!uuid(project?.id) || issueContext?.projectId !== project.id || !Number.isFinite(date(approval?.createdAt)))
    return result('read-failed');
  if (date(approval.createdAt) < date(since, true)) return result('legacy-before-cutoff');
  if (!document) {
    let shortStart = null;
    try { shortStart = parsePackageStart(approvalBody); } catch { return result('research-missing'); }
    if (shortStart?.mode === 'short') {
      return result(shortStart.project === project.id ? 'not-required' : 'research-other-project');
    }
    if (isDirectIdeaApproval(approvalBody)) {
      const ideaLine = blocks(approvalBody, true)
        .filter(block => block.info !== 'mono-idea-snapshot')
        .flatMap(block => (block.fenced ? block.content : block.text).split(/\r?\n/))
        .map(line => line.trim())
        .find(line => /^mono-idea: approved project=([a-f0-9-]+) sha256=[a-f0-9]{64} consent=start$/.test(line));
      if (ideaLine) {
        const id = ideaLine.match(/project=([a-f0-9-]+)/)[1];
        return result(id === project.id ? 'not-required' : 'research-other-project');
      }
    }
    return result('research-missing');
  }
  if (!object(document) || typeof document.id !== 'string' || !document.id ||
      typeof document.url !== 'string' || !document.url || typeof document.body !== 'string' ||
      typeof approvalBody !== 'string') return result('read-failed');
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const idReference = new RegExp(`(?<![\\p{L}\\p{N}_-])${escape(document.id)}(?![\\p{L}\\p{N}_-])`, 'u');
  const urlReference = new RegExp(`(^|[\\s<>"'=(\\[])${escape(document.url)}(?=$|[\\s<>"')\\],;]|\\.(?:\\s|$))`, 'u');
  if (!idReference.test(approvalBody) && !urlReference.test(approvalBody)) return result('research-not-referenced');
  if (document.projectId !== project.id) return result('research-other-project');
  try {
    const fences = blocks(document.body).filter(block => block.info === 'mono-research');
    if (fences.length !== 1) return result('research-bad-record');
    const record = JSON.parse(fences[0].content);
    if (!object(record) || !uuid(record.project) || !['ready', 'hold', 'not-required'].includes(record.outcome) ||
        (['hold', 'not-required'].includes(record.outcome) && (typeof record.reason !== 'string' || !record.reason.trim())))
      return result('research-bad-record');
    if (record.project !== project.id) return result('research-other-project');
    if (record.outcome === 'hold') {
      let parsedStart = null;
      try { parsedStart = parsePackageStart(approvalBody); } catch {}
      const docAt = date(document.updatedAt ?? document.createdAt);
      const ownerStart = (parsedStart ? parsedStart.by === 'owner' : !isDirectIdeaApproval(approvalBody)) &&
        (!Number.isFinite(docAt) || date(approval.createdAt) > docAt);
      const ownerAfter = Number.isFinite(docAt) && comments.some(c => date(c.createdAt) > docAt &&
        ((c.id === ideaVerdict.recordId && isDirectIdeaApproval(c.body)) ||
          blocks(c.body, true).some(b => b.fenced && (b.info === 'text' || b.info === '') &&
            b.content.split(/\r?\n/).some(l => {
              const t = l.trim();
              if (!t.startsWith('mono-idea: resume ')) return false;
              const f = parseKvTokens(t.slice('mono-idea: resume '.length));
              return f?.project === project.id && f.by === 'owner';
            }))));
      if (!ownerStart && !ownerAfter) return result('research-needs-owner');
    }
    return result(record.outcome === 'not-required' ? 'not-required' : 'pass');
  } catch { return result('research-bad-record'); }
}

// The exemptions are decided before touching research/. Dispatch supplies its
// already checked Idea verdict; the CLI obtains the same verdict from the snapshot.
export function checkResearchSnapshot(snapshot, config = {}, ideaVerdict) {
  let projectId = null;
  try {
    const project = optionalJson(path.join(snapshot, 'idea/project.json'));
    const issueContext = optionalJson(path.join(snapshot, 'issue-context.json'));
    projectId = project?.id ?? issueContext?.projectId ?? null;
    validateResearchGate(config.researchGate);
    const approval = optionalJson(path.join(snapshot, 'approval.json'));
    const records = project ? optionalJson(path.join(snapshot, 'idea/idea-records.json')) : undefined;
    let approvalBody;
    if (!ideaVerdict) {
      const lane = optionalJson(path.join(snapshot, 'issue-only.json'));
      approvalBody = approval ? fs.readFileSync(path.join(snapshot, 'approval.md'), 'utf8') : undefined;
      ideaVerdict = checkIdea({ mode: 'approved', project, issueContext, issueOnlySeam: lane?.seam,
        approval: approval ? { ...approval, body: approvalBody } : undefined,
        records: project ? (records ?? readJson(path.join(snapshot, 'idea/idea-records.json'))) : undefined,
        references: project ? readSnapshotReferences(snapshot) : undefined,
        since: config.ideaGate?.since,
        headings: config.ideaGate?.headings
          ? headingDictionary(config.ideaGate.headings, config.languages?.linear ?? project?.language)
          : (config.languages?.linear ? configuredHeadings(config) : undefined) });
    }
    const input = { ideaVerdict, project, issueContext, approval, comments: records?.comments ?? [],
      since: config.researchGate?.since === undefined ? RESEARCH_GATE_DEFAULT_SINCE : config.researchGate.since };
    const exempt = checkResearch(input);
    if (exempt.code !== 'research-missing') return { ...exempt, projectId };
    const resolvedApprovalBody = approvalBody ?? (fs.existsSync(path.join(snapshot, 'approval.md')) ? fs.readFileSync(path.join(snapshot, 'approval.md'), 'utf8') : undefined);
    const metadata = optionalJson(path.join(snapshot, 'research/document.json'));
    if (metadata === undefined) {
      return { ...checkResearch({ ...input, approvalBody: resolvedApprovalBody }), projectId };
    }
    const document = { ...metadata, body: fs.readFileSync(path.join(snapshot, 'research/document.md'), 'utf8') };
    const result = checkResearch({ ...input, document, approvalBody: resolvedApprovalBody });
    return { ...result, projectId };
  } catch (error) {
    return { ok: false, code: error.code === 'bad-since' ? 'bad-since' : 'read-failed', documentId: null, projectId };
  }
}

function openingFence(line) {
  const open = line.match(/^ {0,3}(`{3,}|~{3,})([^\r]*)\r?$/);
  return open && !(open[1][0] === '`' && open[2].includes('`')) ? open : null;
}

function closesFence(line, fence) {
  const close = line.match(/^ {0,3}(`+|~+)[ \t]*\r?$/);
  return close && close[1][0] === fence[0] && close[1].length >= fence.length;
}

// Fences are opaque, including their whitespace. Only top-level ordinary lines
// can declare sections; the same scanner extracts the comment's snapshot fence.
function blocks(markdown, allowUnclosed = false) {
  if (typeof markdown !== 'string') fail('read-failed');
  const lines = markdown.split('\n'), result = [];
  for (let i = 0; i < lines.length; i++) {
    const open = openingFence(lines[i]);
    if (!open) {
      result.push({ text: lines[i], fenced: false }); continue;
    }
    const fence = open[1], start = i, content = [];
    for (i++; i < lines.length; i++) {
      if (closesFence(lines[i], fence)) break;
      content.push(lines[i]);
    }
    if (i === lines.length && !allowUnclosed) fail('unsupported-format');
    result.push({ text: lines.slice(start, i + 1).join('\n'), fenced: true, info: open[2].trim(), content: content.join('\n') });
  }
  return result;
}
export { blocks as approvalBlocks };

function resolveCard(attrs, cards) {
  const fields = new Map();
  for (const [, key, value] of attrs.matchAll(/([\w-]+)="([^"]*)"/g)) {
    if (fields.has(key)) return null;
    fields.set(key, value);
  }
  if ([...fields.keys()].some(key => !['id', 'href', 'label'].includes(key))) return null;
  const id = fields.get('id');
  if (!uuid(id)) return null;
  if (cards.self && id === cards.self.uuid) {
    if (fields.has('href') && (!cards.self.url || fields.get('href') !== cards.self.url)) return null;
    return cards.self.id;
  }
  const ref = cards.refs.get(id);
  if (!ref || fields.get('href') !== ref.url) return null;
  return ref.id;
}

const unwrapLinkAngles = value => value.replace(/\]\(<([^<>\n]+)>\)/g, ']($1)');
const SIMPLE_HTTP_URL = /^https?:\/\/[^\s"'<>()[\]\\\x00]+$/;
const LINK_SUFFIX_CHAR = /^[ \t.,;:!?)"'»”’*_–—\-]/u;
const skipLinkNormalization = raw => /^(?: {0,3}>| {4,}|\t)/.test(raw);

function validLinkPrefix(parts, i) {
  let k = i - 1;
  while (k >= 0 && !parts[k].literal && !parts[k].escaped && (parts[k].text === '' || parts[k].text === '*' || parts[k].text === '_')) k--;
  if (k < 0) return true;
  const prev = parts[k];
  if (prev.literal || prev.escaped) return false;
  if (/[ \t]$/.test(prev.text)) return true;
  if (prev.text === '(') {
    let m = k - 1;
    while (m >= 0 && !parts[m].literal && !parts[m].escaped && parts[m].text === '') m--;
    if (m < 0) return true;
    const before = parts[m];
    return !before.literal && !before.escaped && /[ \t]$/.test(before.text);
  }
  return false;
}

function validLinkSuffix(parts, end) {
  let n = end + 1;
  while (n < parts.length && !parts[n].literal && parts[n].text === '') n++;
  if (n >= parts.length) return true;
  const next = parts[n];
  return !next.literal && LINK_SUFFIX_CHAR.test(next.text);
}

// Canonicalize simple `[label](url)` and `[label](<url>)` to an internal-only form for freshness.
// Escaping `\0` in plain text keeps escaped `\[label\](...)` distinct from a real link in both directions.
function normalizeIdeaLinks(parts) {
  const esc = s => s.replace(/\x00/g, '\x000');
  let out = '', i = 0;
  while (i < parts.length) {
    const part = parts[i];
    if (part.literal || part.escaped || part.text !== '[' || !validLinkPrefix(parts, i)) {
      out += esc(part.text); i++; continue;
    }
    let close = -1;
    for (let j = i + 1; j < parts.length; j++) {
      const cur = parts[j];
      if (!cur.literal && !cur.escaped && cur.text === ']') { close = j; break; }
      if (cur.escaped || /[\[\]\\]/.test(cur.text)) break;
    }
    const openParen = close > i + 1 ? parts[close + 1] : null;
    if (!openParen || openParen.literal || openParen.escaped || openParen.text !== '(') {
      out += esc(part.text); i++; continue;
    }
    const angled = parts[close + 2] && !parts[close + 2].literal && !parts[close + 2].escaped && parts[close + 2].text === '<';
    let dest = '', end = -1;
    for (let j = close + (angled ? 3 : 2); j < parts.length; j++) {
      const cur = parts[j];
      if (cur.literal || cur.escaped) break;
      if (angled) {
        if (cur.text === '>') {
          const next = parts[j + 1];
          if (next && !next.literal && !next.escaped && next.text === ')') end = j + 1;
          break;
        }
      } else if (cur.text === ')') {
        end = j;
        break;
      }
      dest += cur.text;
    }
    if (end !== -1 && SIMPLE_HTTP_URL.test(dest) && validLinkSuffix(parts, end)) {
      for (let j = i; j <= close; j++) out += esc(parts[j].text);
      out += `\x00L(${dest})`;
      i = end + 1;
      continue;
    }
    out += esc(part.text);
    i++;
  }
  return out;
}

function ordinary(text, cards = null, { unwrapLinks = false } = {}) {
  const sourceLines = text.split('\n');
  // Block structure uses source lines, before inline spans can hide markers or
  // introduce synthetic whitespace. Fences and headings were handled by blocks/sections.
  for (const raw of sourceLines) {
    if (/^(?: {2,}|[ \t]*\t[ \t]*)(?:[*+-]|\d+[.)])[ \t]+/.test(raw)) fail('unsupported-format');
    if (raw.includes('|')) {
      const cells = raw.trim().replace(/^\||\|$/g, '').split('|');
      if (cells.every(cell => /^\s*:?-+:?\s*$/.test(cell))) fail('unsupported-format');
    }
  }
  const lines = [{ parts: [], literal: false }];
  function append(value, literal = false, escaped = false) {
    const pieces = value.split('\n');
    for (const [index, piece] of pieces.entries()) {
      if (index) lines.push({ parts: [], literal });
      const line = lines.at(-1);
      line.parts.push({ text: piece, literal, escaped });
      line.literal ||= literal;
    }
  }
  for (let i = 0; i < text.length;) {
    if (text[i] === '`') {
      const run = text.slice(i).match(/^`+/)[0];
      let end = i + run.length;
      while ((end = text.indexOf(run, end)) !== -1) {
        if (text[end - 1] !== '`' && text[end + run.length] !== '`') break;
        end += run.length;
      }
      if (end !== -1) {
        const span = text.slice(i, end + run.length);
        if (span.includes('\n')) fail('unsupported-format');
        append(span, true); i = end + run.length; continue;
      }
      append(run); i += run.length;
    } else if (cards && text[i] === '<' && text.startsWith('<project', i)) {
      let slashes = 0;
      for (let j = i - 1; j >= 0 && text[j] === '\\'; j--) slashes++;
      PROJECT_CARD.lastIndex = i;
      const match = slashes % 2 === 0 ? PROJECT_CARD.exec(text) : null;
      const end = match ? PROJECT_CARD.lastIndex : -1;
      const prevEmitted = lines.at(-1).parts.at(-1)?.text ?? '';
      const resolved = match && !/[\p{L}\p{N}]$/u.test(text.slice(0, i)) && !/[\p{L}\p{N}]$/u.test(prevEmitted) && !/^[\p{L}\p{N}]/u.test(text.slice(end))
        ? resolveCard(match[1], cards) : null;
      if (resolved) { append(resolved); i = end; continue; }
      append(text[i++]);
    } else if (text[i] === '\\' && text[i + 1] && /[\\`*\[\]_#>]/.test(text[i + 1])) {
      const next = text[i + 1];
      append(/[*\[\]_#>]/.test(next) ? next : text.slice(i, i + 2), false, true); i += 2;
    } else { append(text[i++]); }
  }
  let inList = false;
  return lines.map((line, index) => {
    const raw = sourceLines[index];
    while (line.parts.length && !line.parts.at(-1).literal) {
      const last = line.parts.at(-1);
      last.text = last.text.replace(/[ \t\r]+$/, '');
      if (last.text) break;
      line.parts.pop();
    }
    let value = unwrapLinks && !skipLinkNormalization(raw)
      ? normalizeIdeaLinks(line.parts)
      : line.parts.map(part => part.text).join('');
    const list = /^(?:[*+-]|\d+[.)])[ \t]+/.test(raw) ||
      (inList && /^(?: {2,}|\t)\S/.test(raw) && !line.parts[0]?.literal);
    if (value) inList = list;
    if (/^[*+-][ \t]+/.test(raw)) value = value.replace(/^[*+-][ \t]+/, '* ');
    return { text: value, list, literal: line.literal };
  });
}

function sections(markdown, headings, rejectOutside = false) {
  const dictionary = headingDictionary(headings), found = {};
  let current = null;
  for (const block of blocks(markdown)) {
    const heading = !block.fenced && block.text.match(/^##[ \t]+(.+?)[ \t]*\r?$/);
    if (rejectOutside && !block.fenced && !heading && /^ {0,3}##(?:[ \t]|\r?$)/.test(block.text)) fail('unsupported-format');
    if (heading) {
      current = KEYS.find(key => dictionary[key] === heading[1]) ?? null;
      if (rejectOutside && !current) fail('unsupported-format');
      if (current) {
        if (found[current]) fail('duplicate-heading');
        found[current] = [];
      }
    } else if (current) found[current].push(block);
    else if (rejectOutside && block.text.trim()) fail('unsupported-format');
  }
  if (REQUIRED_KEYS.some(key => !found[key])) fail('missing-heading');
  return found;
}

function normalized(section, cards = null, options = undefined) {
  const lines = [];
  let prose = [];
  const flush = () => { if (prose.length) lines.push(...ordinary(prose.join('\n'), cards, options)); prose = []; };
  for (const block of section) {
    if (block.fenced) { flush(); lines.push({ text: block.text, list: false, literal: true, fenced: true }); }
    else prose.push(block.text);
  }
  flush();
  const result = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].text !== '' || lines[i].literal) { result.push(lines[i]); continue; }
    let next = i + 1;
    while (next < lines.length && lines[next].text === '' && !lines[next].literal) next++;
    if (result.length && next < lines.length && !(result.at(-1).list && lines[next].list)) result.push({ text: '', list: false });
    i = next - 1;
  }
  return result;
}

function freshnessText(section, cards = null) {
  const lines = normalized(section, cards, { unwrapLinks: true });
  return lines.filter((line, index) => {
    const previous = lines[index - 1], next = lines[index + 1];
    return !(line.text === '' && previous?.text && !previous.fenced && !previous.list && next?.list);
  }).map(line => line.text).join('\n');
}

function fingerprintSections(found, headings) {
  const dictionary = headingDictionary(headings);
  return sha256(KEYS.filter(key => Object.hasOwn(found, key))
    .map(key => `## ${dictionary[key]}\n\n${normalized(found[key]).map(line => line.text).join('\n')}`).join('\n\n'));
}

export function ideaFingerprint(markdown, headings = 'ru', fallbackLanguage) {
  const dictionary = headingDictionary(headings, fallbackLanguage);
  return fingerprintSections(sections(markdown, dictionary), dictionary);
}

function verdict(code, projectId = null, recordId = null, fingerprint = null) {
  return { ok: ['pass', 'legacy-before-cutoff', 'legacy-migrate', 'issue-only'].includes(code), code,
    projectId, recordId, fingerprint, digest: digest({ projectId, recordId, fingerprint, code }) };
}

function approvedRecord(comment, projectId, headings) {
  const parsed = blocks(comment.body);
  const markerText = parsed.filter(block => block.info !== 'mono-idea-snapshot').map(block => block.fenced ? block.content : block.text).join('\n');
  const allMarkers = markerText.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('mono-idea:'));
  const markers = allMarkers.filter(line => !/^mono-idea: (?:defer|resume) /.test(line));
  const snapshots = parsed.filter(block => block.info === 'mono-idea-snapshot');
  if (!markers.length && !snapshots.length) return null;
  if (markers.length !== 1 || snapshots.length !== 1) fail('bad-record');
  const match = markers[0].match(/^mono-idea: approved project=([a-f0-9-]+) sha256=([a-f0-9]{64})(?: consent=(start|defer))?$/);
  if (!match || !uuid(match[1])) fail('bad-record');
  if (match[1] !== projectId) fail('other-project');
  const found = sections(snapshots[0].content, headings);
  const fingerprint = fingerprintSections(found, headings);
  if (fingerprint !== match[2]) fail('bad-record');
  return { recordId: comment.id, createdAt: comment.createdAt, fingerprint, found, consent: match[3] ?? 'legacy' };
}

function isIdeaBodyFresh(project, selected, headings, refs = new Map()) {
  const live = sections(project.body, headings);
  const compared = {};
  for (const key of BODY_KEYS) {
    if (!Object.hasOwn(selected.found, key)) continue;
    if (!Object.hasOwn(live, key)) return false;
    compared[key] = live[key];
  }
  if (Object.hasOwn(selected.found, 'unknowns')) compared.unknowns = selected.found.unknowns;
  const selfKey = text(project.key) && PROJECT_KEY.test(project.key) ? project.key : null;
  const selfUrl = text(project.url) ? project.url : null;
  const cards = selfKey || refs.size
    ? { self: selfKey ? { uuid: project.id, id: selfKey, url: selfUrl } : null, refs }
    : null;
  const keys = KEYS.filter(key => Object.hasOwn(selected.found, key));
  return fingerprintSections(compared, headings) === selected.fingerprint ||
    keys.every(key => freshnessText(compared[key], cards) === freshnessText(selected.found[key], cards));
}

function parseKvTokens(raw) {
  const fields = {};
  for (const token of raw.split(/\s+/).filter(Boolean)) {
    const match = token.match(/^([^=]+)=(.+)$/);
    if (!match || Object.hasOwn(fields, match[1])) return null;
    fields[match[1]] = match[2];
  }
  return fields;
}

function consentTimeline(comments, projectId, selected) {
  const events = [], revokedGrants = new Set(), forwardGrants = new Map();
  if (selected && selected.consent !== 'legacy')
    events.push({ kind: selected.consent === 'defer' ? 'defer' : 'idea-start', createdAt: selected.createdAt });
  for (const comment of comments) {
    let parsed;
    try { parsed = blocks(comment.body, true); } catch { continue; }
    for (const block of parsed) {
      if (block.info === 'mono-idea-snapshot' || block.info === 'mono-tech-page') continue;
      if (!block.fenced) {
        if (/Старт работ за владельцем/u.test(block.text) && !/^ {0,3}>/.test(block.text))
          events.push({ kind: 'owner-only-start', createdAt: comment.createdAt });
        continue;
      }
      if (block.info !== 'text' && block.info !== '') continue;
      for (const raw of block.content.split(/\r?\n/)) {
        const line = raw.trim();
        if (line.startsWith('mono-idea: approved ')) {
          const f = parseKvTokens(line.slice('mono-idea: approved '.length));
          if (f?.project === projectId && f.consent === 'defer') events.push({ kind: 'defer', createdAt: comment.createdAt });
          continue;
        }
        for (const [prefix, kind] of [['mono-idea: defer ', 'defer'], ['mono-idea: resume ', 'resume'],
          ['mono-forward: granted ', 'grant'], ['mono-forward: revoked ', 'forward-revoked']]) {
          if (!line.startsWith(prefix)) continue;
          const f = parseKvTokens(line.slice(prefix.length));
          if (f?.project !== projectId) continue;
          if (kind === 'grant') forwardGrants.set(comment.id, date(comment.createdAt));
          else if (kind === 'resume') {
            if (f.by === 'owner' && (!f.idea || !selected || f.idea === selected.recordId))
              events.push({ kind, createdAt: comment.createdAt });
          } else {
            if (kind === 'forward-revoked' && f.consent) revokedGrants.add(f.consent);
            events.push({ kind, createdAt: comment.createdAt });
          }
        }
      }
    }
  }
  const priority = { 'idea-start': 0, resume: 1, defer: 2, 'owner-only-start': 3, 'forward-revoked': 4 };
  events.sort((a, b) => date(a.createdAt) - date(b.createdAt) || priority[a.kind] - priority[b.kind]);
  const codes = { defer: 'start-deferred', 'owner-only-start': 'owner-start-required', 'forward-revoked': 'consent-revoked' };
  let autoStart = true, restrictionCode = null, restrictedAt = -Infinity;
  for (const ev of events) {
    if (ev.kind === 'idea-start' || ev.kind === 'resume') { autoStart = true; restrictionCode = null; }
    else { autoStart = false; restrictionCode = codes[ev.kind]; restrictedAt = Math.max(restrictedAt, date(ev.createdAt)); }
  }
  return { autoStart, restrictionCode, restrictedAt, revokedGrants, forwardGrants, events };
}

function citedForwardBlock(body, timeline) {
  if (typeof body !== 'string') return null;
  let parsed;
  try { parsed = blocks(body, true); } catch { return null; }
  const refs = parsed.filter(block => !block.fenced)
    .map(block => block.text.trim().match(/^(?:[-*]\s+)?Согласие наперёд:\s*(.+)$/u)?.[1]?.trim())
    .filter(Boolean);
  for (const ref of refs) {
    if ([...timeline.revokedGrants].some(id => ref === id || ref.endsWith('#comment-' + id))) return 'consent-revoked';
    const grantId = [...timeline.forwardGrants.keys()].find(id => ref === id || ref.endsWith('#comment-' + id));
    if (grantId !== undefined) {
      const grantedAt = timeline.forwardGrants.get(grantId);
      if (timeline.events.some(ev => ev.kind === 'forward-revoked' && date(ev.createdAt) >= grantedAt)) return 'consent-revoked';
    }
    if (!timeline.autoStart) return timeline.restrictionCode ?? 'start-deferred';
  }
  return null;
}

// Single source of truth for Idea consent validity and work-start authorization (rules A-D).
export function evaluateIdeaConsent({
  project, comments, headings, references = new Map(), approval, issueKey,
  since = IDEA_GATE_DEFAULT_SINCE, requireFresh = false, requireStart = false, tryFallbackHeadings = false,
} = {}) {
  const projectId = project.id;
  const sorted = [...comments].sort((a, b) => date(b.createdAt) - date(a.createdAt));
  const candidates = tryFallbackHeadings ? [headings, DEFAULT_HEADINGS.ru, DEFAULT_HEADINGS.en] : [headings];
  let selected = null, matchedHeadings = headings, error = null;
  for (const comment of sorted) {
    if (!comment.body.includes('mono-idea:') && !comment.body.includes('mono-idea-snapshot')) continue;
    for (const dict of candidates) {
      try {
        const rec = approvedRecord(comment, projectId, dict);
        if (rec) { selected = rec; matchedHeadings = dict; break; }
      } catch (failure) {
        if (tryFallbackHeadings && failure.code === 'missing-heading') continue;
        error ??= failure.code;
        break;
      }
    }
    if (selected) break;
  }
  const out = (ok, code, extra = {}) => ({
    ok, consentValid: extra.consentValid ?? ok, startAllowed: extra.startAllowed ?? ok, code, projectId,
    recordId: 'recordId' in extra ? extra.recordId : (selected?.recordId ?? null),
    fingerprint: 'fingerprint' in extra ? extra.fingerprint : (selected?.fingerprint ?? null), ...extra,
  });
  const timeline = consentTimeline(comments, projectId, selected);
  const startComment = approval !== undefined
    ? { id: approval.commentId, createdAt: approval.createdAt, body: approval.body }
    : (requireStart ? sorted.find(comment => comment.body.includes('mono-package: start') && parsePackageStart(comment.body)) ?? null : null);
  const start = startComment ? parsePackageStart(startComment.body) : null;
  if (start) {
    if (start.project !== projectId) fail('other-project');
    if (start.by === 'idea' && issueKey && !start.issues.split(',').map(pair => pair.match(START_ISSUE_PAIR)?.[1]).some(member => sameIssueNumber(member, issueKey)))
      fail('issue-not-in-start');
  }
  const directIdea = !start && (approval !== undefined
    ? isDirectIdeaApproval(approval.body)
    : Boolean(requireStart && selected?.consent === 'start'));
  const autonomous = Boolean(directIdea || start?.by === 'idea');
  const isLegacyProject = date(project.createdAt) < date(since, true);
  const preCutoff = Boolean(requireStart && isLegacyProject && approval && date(approval.createdAt) < date(since, true));

  // Rule A: real owner consent on this project's idea (or accepted legacy/short/pre-cutoff format).
  if (autonomous) {
    if (!selected) return out(false, error ?? 'no-record', { recordId: null, fingerprint: null });
    if (directIdea && approval && approval.commentId !== selected.recordId) return out(false, 'bad-record');
    if (start?.by === 'idea' && start.idea !== selected.recordId) return out(false, 'bad-record');
  } else if (!selected && requireStart && !preCutoff && start &&
      (start.by === 'owner'
        ? (start.mode === 'short' || isLegacyProject || (error !== null && error !== 'other-project'))
        : (start.by === 'orchestrator' && !isLegacyProject && (start.mode === 'short' || (error !== null && error !== 'other-project'))))) {
    selected = { recordId: startComment.id, createdAt: startComment.createdAt, fingerprint: sha256(startComment.body), syntheticStart: true };
  }
  if (!selected && !preCutoff)
    return out(false, error ?? (!requireStart && isLegacyProject ? 'legacy-migrate' : 'no-record'), { recordId: null, fingerprint: null });

  // Rule D: freshness checked once (stage/fresh checks, or direct Idea start without a package start).
  if ((requireFresh || directIdea) && selected && !selected.syntheticStart && !isIdeaBodyFresh(project, selected, matchedHeadings, references))
    return out(false, 'stale');
  if (!requireStart) return out(true, 'pass', { startAllowed: timeline.autoStart, restrictionCode: timeline.restrictionCode });

  // Rule C: Canceled blocks all start paths; Idea blocks only the autonomous path (by=idea / direct Idea).
  if (project.status === 'Canceled' || (autonomous && project.status === 'Idea'))
    return out(false, 'idea-status-blocked', { consentValid: true, startAllowed: false });

  // Rule B: latest explicit owner word is not pause, revoke, or owner-only start.
  if (start?.by === 'owner' && start.idea !== undefined && selected && !selected.syntheticStart && start.idea !== selected.recordId)
    return out(false, 'bad-record', { consentValid: true, startAllowed: false });
  const forwardBlock = startComment ? citedForwardBlock(startComment.body, timeline) : null;
  if (forwardBlock) return out(false, forwardBlock, { consentValid: true, startAllowed: false });
  if (!timeline.autoStart) {
    const startAt = startComment ? date(startComment.createdAt) : NaN;
    const citesPrePauseIdea = Boolean(start?.idea && selected && date(selected.createdAt) <= timeline.restrictedAt);
    const newOwnerDecision = Boolean(startComment && !directIdea && !citesPrePauseIdea &&
      Number.isFinite(startAt) && startAt > timeline.restrictedAt &&
      (start?.by === 'owner' || (!start && timeline.restrictionCode !== 'owner-start-required')));
    if (!newOwnerDecision) return out(false, timeline.restrictionCode ?? 'start-deferred', { consentValid: true, startAllowed: false });
  }
  if (preCutoff) return out(true, 'legacy-before-cutoff', { recordId: null, fingerprint: null });
  return out(true, 'pass', { restrictionCode: null });
}

export function checkIdea({ mode, project, records, approval, since = IDEA_GATE_DEFAULT_SINCE, headings, issueOnlySeam, issueContext, references } = {}) {
  const projectId = typeof project?.id === 'string' ? project.id : null;
  if (!Number.isFinite(date(since, true))) return verdict('bad-since', projectId);
  try {
    if (!['fresh', 'approved'].includes(mode)) fail('read-failed');
    if (issueOnlySeam !== undefined) {
      if (project || (issueContext && issueContext.projectId !== null)) fail('other-project');
      if (references !== undefined) fail('reference-read-failed');
      return verdict(issueOnlySeam?.package_kind === 'issue-only' && issueOnlySeam?.lifecycle_state_entity === 'issue' &&
        issueOnlySeam?.approval_status === 'approved-fresh' ? 'issue-only' : 'no-record');
    }
    if (!object(project) || !uuid(project.id) || !Number.isFinite(date(project.createdAt)) ||
        typeof project.body !== 'string' || typeof project.status !== 'string' || typeof project.language !== 'string' ||
        !object(records) || records.complete !== true || !Array.isArray(records.comments)) fail('read-failed');
    const refs = normalizeReferences(references, project);
    headings = headingDictionary(headings ?? project.language, project.language);
    if (issueContext && issueContext.projectId !== project.id) fail('other-project');
    const ids = new Set();
    for (const comment of records.comments) {
      if (!object(comment) || typeof comment.id !== 'string' || !comment.id || ids.has(comment.id) ||
          !Number.isFinite(date(comment.createdAt)) || typeof comment.body !== 'string') fail('read-failed');
      ids.add(comment.id);
    }
    if (approval !== undefined) {
      if (!object(approval) || typeof approval.commentId !== 'string' || !Number.isFinite(date(approval.createdAt)) ||
          typeof approval.body !== 'string' || !/^[a-f0-9]{64}$/.test(approval.bodySha256 ?? '')) fail('read-failed');
      const comment = records.comments.find(comment => comment.id === approval.commentId);
      if (!comment || comment.createdAt !== approval.createdAt) fail('other-project');
      if (sha256(approval.body) !== approval.bodySha256 || sha256(comment.body) !== approval.bodySha256) fail('read-failed');
    }
    const consent = evaluateIdeaConsent({
      project, comments: records.comments, headings, references: refs, approval,
      issueKey: issueContext?.issueKey, since,
      requireFresh: mode === 'fresh',
      requireStart: mode === 'approved',
    });
    return verdict(consent.code, consent.projectId, consent.recordId, consent.fingerprint);
  } catch (error) {
    return verdict(['bad-record', 'other-project', 'missing-heading', 'duplicate-heading', 'unsupported-format', 'reference-read-failed', 'read-failed',
      'start-deferred', 'owner-start-required', 'consent-revoked', 'idea-status-blocked', 'issue-not-in-start'].includes(error.code) ? error.code : 'read-failed', projectId);
  }
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function optionalJson(file) { return fs.existsSync(file) ? readJson(file) : undefined; }

function configuredHeadings(config) {
  return headingDictionary(config.ideaGate?.headings ?? config.languages?.linear ?? 'ru', config.languages?.linear);
}

// The product repository holding the cwd; null when the cwd is not inside a checkout.
function repositoryRoot(start = process.cwd()) {
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (path.dirname(dir) === dir) return null;
  }
}

// host/owner/repo of the checkout's remotes (linked worktrees included); empty when unreadable.
function repositoryRemotes(repo) {
  try {
    let gitDir = path.join(repo, '.git');
    if (fs.statSync(gitDir).isFile()) {
      gitDir = path.resolve(repo, fs.readFileSync(gitDir, 'utf8').match(/^gitdir:\s*(.+)$/m)[1].trim());
      const common = path.join(gitDir, 'commondir');
      if (fs.existsSync(common)) gitDir = path.resolve(gitDir, fs.readFileSync(common, 'utf8').trim());
    }
    return new Set([...fs.readFileSync(path.join(gitDir, 'config'), 'utf8').matchAll(/^\s*url\s*=\s*(\S+)\s*$/gm)]
      .map(match => match[1].match(/^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^/@:\s]+@)?([^/:\s]+(?::\d+)?)[/:]([^/:\s]+\/[^/\s]+?)(?:\.git)?\/?$/i)
        ?.slice(1).join('/').toLowerCase()).filter(Boolean));
  } catch { return new Set(); }
}

// Read-only git lookup: true when <rev>:<path> names an object in the repository.
function gitHas(repo, spec) {
  return spawnSync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', spec], { stdio: 'ignore' }).status === 0;
}

// A slash makes a path explicit; bare filenames need a file suffix to exclude dotted config keys.
const BACKTICKED_PATH = /`((?:[\w.-]+\/)+[\w.-]+|[\w.-]+\.(?:md|markdown|jsonc?|ya?ml|toml|ini|cfg|conf|txt|csv|xml|html?|css|scss|[cm]?js|jsx|[cm]?ts|tsx|py|go|rs|rb|php|java|kt|swift|[ch]|[ch]pp|sh|sql|lock))(?::\d+(?:-\d+)?)?`/gi;
const PATH_LIKE = new RegExp(`https?:\\/\\/[^/\\s]+\\/[^/\\s]+\\/[^/\\s]+\\/(?:-\\/)?(?:blob|tree)\\/|${BACKTICKED_PATH.source}`, 'i');

// Advisory only: the brief draft stays outside the fingerprint and may quote old project text,
// so findings are reported for the agent to fix in its own fact lines and never block the record.
// A blob/tree link is checked on the branch it names (local or origin/, slashes in the branch
// allowed), because the link opens that branch, not the working tree; backticked paths are
// checked in the working tree. Without a readable git repository both fall back to the tree.
export function lintNotes(notes, repo = repositoryRoot()) {
  const warnings = [], remotes = repo ? repositoryRemotes(repo) : new Set();
  const git = Boolean(repo) && spawnSync('git', ['-C', repo, 'rev-parse', '--git-dir'], { stdio: 'ignore' }).status === 0;
  const clean = file => {
    let named = file.replace(/[.,;:!?]+$/, '');
    try { named = decodeURIComponent(named); } catch {}
    named = named.replace(/^\/+/, '');
    return !named || named.split('/').includes('..') ? null : named;
  };
  const inTree = (line, file) => {
    const named = clean(file);
    if (named && !fs.existsSync(path.join(repo, named))) warnings.push({ line, kind: 'missing-path', path: named });
  };
  const onBranch = (line, rest) => {
    const parts = (clean(rest) ?? '').split('/').filter(Boolean);
    if (parts.length < 2) return;
    if (!git) return inTree(line, parts.slice(1).join('/'));
    for (let cut = 1; cut < parts.length; cut++) {
      const ref = parts.slice(0, cut).join('/'), file = parts.slice(cut).join('/');
      if (ref.startsWith('-')) continue;
      if (gitHas(repo, `${ref}:${file}`) || gitHas(repo, `origin/${ref}:${file}`)) return;
    }
    warnings.push({ line, kind: 'missing-path', path: parts.slice(1).join('/') });
  };
  notes.split('\n').forEach((text, index) => {
    const line = index + 1;
    if (text.includes('\u2014')) warnings.push({ line, kind: 'long-dash' });
    if (!repo) return;
    for (const match of text.matchAll(/https?:\/\/([^/\s]+)\/([^/\s]+\/[^/\s]+)\/(?:-\/)?(?:blob|tree)\/([^\s#?<>()\]]+)/g))
      if ((!remotes.size || remotes.has(`${match[1]}/${match[2]}`.toLowerCase())) && !/^[0-9a-f]{7,40}\//i.test(match[3])) onBranch(line, match[3]);
    for (const match of text.matchAll(BACKTICKED_PATH)) inTree(line, match[1]);
  });
  return warnings;
}

// The first line a person sees in the Idea approval record and the folded block that carries its machine line.
// It follows the product's Linear language, so the stage can publish the generated file unchanged.
const IDEA_LEAD = {
  ru: {
    plain: 'Описание идеи утверждено и записано в проект. От владельца ничего не нужно.',
    withQuestions: 'Описание идеи утверждено и записано в проект.',
  },
  en: {
    plain: 'The idea description is approved and recorded in the project. Nothing is needed from the owner.',
    withQuestions: 'The idea description is approved and recorded in the project.',
  },
};
const QUESTION_LABEL = /^\s*(?:\*\*|__)?(?:до начала работы выясню|вопросы?(?:\s+[^:\n]*)?|before (?:work )?starts?|before starting[^:\n]*|open questions?(?:\s+[^:\n]*)?|questions?(?:\s+[^:\n]*)?)(?:\*\*|__)?\s*:(.*)$/iu;
const DECISION_META = /^\s*(?:решение владельца|поправка)\s*:/iu;
function hasQuestionLine(line) {
  const match = QUESTION_LABEL.exec(line);
  return Boolean(match && match[1].replace(/^(?:\*\*|__)\s*/, '').trim());
}
function hasRecordQuestions(decisionText, foundSections) {
  if (foundSections?.unknowns?.some(block => (block.fenced ? block.content : block.text).trim())) return true;
  if (!decisionText) return false;
  return decisionText.split('\n').some(line =>
    hasQuestionLine(line) ||
    (!DECISION_META.test(line) && /\?(?=\s|$)/u.test(line.replace(/`[^`]*`/g, ''))));
}
// Russian by default (no language set) and for Russian; English for English and any other language.
const ideaLead = (config, withQuestions = false) =>
  IDEA_LEAD[[undefined, 'Russian', 'ru'].includes(config.languages?.linear) ? 'ru' : 'en'][withQuestions ? 'withQuestions' : 'plain'];
const AGENT_FOLD = '>>> **Для агента**';
// The owner's visible lines of an Idea record: «Решение владельца: …» first, then optional «Поправка: …» and
// «Ведёт сессия проекта.» / «Ведёт владелец.» (legacy «Ведёт оркестратор.» stays readable). Nothing here may open a fence or a fold, or pose as a machine or brief line.
function ownerLines(text) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  if (!/^Решение владельца: \S/.test(lines[0]) || lines.slice(1).some(line => line.startsWith('Решение владельца')) ||
      lines.some(line => /^ {0,3}(?:`{3,}|~{3,})/.test(line) || /^\s*(?:>>>|mono-|Бриф:)/.test(line) || line.includes('Владелец: ответил ')))
    fail('read-failed');
  return lines.join('\n');
}

const BRIEF_ERRORS = {
  'brief-draft-missing': 'нужен исходный черновик --brief-draft',
  'brief-draft-unreadable': 'не удалось прочитать --brief-draft',
  'brief-draft-empty': 'в brief.md нет текста брифа',
  'brief-read-failed': 'нет полного ответа RetrieveEntities для документа в --brief-read или файл не читается',
  'project-read-failed': 'нет полного ответа RetrieveEntities для проекта в --project-read или файл не читается',
  'reference-read-failed': 'проверьте отдельные ответы RetrieveEntities по номерам упомянутых проектов в --reference-read',
  'brief-empty': 'в ответе RetrieveEntities нет текста брифа',
  'brief-truncated': 'Linear вернул сокращённый текст брифа',
  'brief-block-invalid': 'нужен единственный блок mono-brief в конце брифа',
  'brief-block-project': 'UUID в блоке mono-brief не совпадает с --project',
  'brief-unbound': 'документ не привязан к проекту',
  'brief-other-project': 'документ привязан к другому проекту',
  'brief-url-mismatch': 'ссылка на документ не совпадает с --brief',
  'project-read-mismatch': 'UUID из RetrieveEntities не совпадает с --project',
  'project-status-missing': 'в ответе RetrieveEntities нет названия статуса',
};

function unwrapEntity(value, code, expectedType = null) {
  if (object(value) && Array.isArray(value.entities)) {
    if (value.entities.length !== 1 || !object(value.entities[0])) fail(code);
    const ent = value.entities[0];
    if (expectedType && entityTypeOf(ent) !== expectedType) fail(code);
    if (ent.trashed === true) fail(code);
    return ent;
  }
  if (object(value)) {
    if (expectedType && entityTypeOf(value) && entityTypeOf(value) !== expectedType) fail(code);
    if (value.trashed === true) fail(code);
  }
  return value;
}

function readResponse(file, code, expectedType = null) {
  let value;
  try {
    value = readJson(file);
    // Linear may return its object directly or as the payload of a native MCP result.
    if (value?.isError || value?.is_error ||
        (Array.isArray(value?.content) && value.content.some(block => block?.isError || block?.is_error))) fail(code);
    if (value?.structuredContent != null) value = value.structuredContent;
    else if (Array.isArray(value?.content)) {
      const [block] = value.content;
      if (value.content.length !== 1 || block?.type !== 'text' || typeof block.text !== 'string') fail(code);
      value = JSON.parse(block.text);
    }
    value = unwrapEntity(value, code, expectedType);
  } catch { fail(code); }
  if (!object(value) || value.isError || value.is_error) fail(code);
  return value;
}

function normalizeReferences(entries, project) {
  if (entries === undefined) return new Map();
  if (!Array.isArray(entries)) fail('reference-read-failed');
  const refs = new Map();
  const keys = new Set(text(project.key) ? [project.key] : []);
  const urls = new Set(text(project.url) ? [project.url] : []);
  for (const entry of entries) {
    if (!object(entry)) fail('reference-read-failed');
    const normalized = normalizeProjectEntity(entry);
    const ref = normalized?.uuid, id = normalized?.key, url = normalized?.url;
    if (!normalized || normalized.trashed || !uuid(ref) || ref === project.id || !text(id) || !PROJECT_KEY.test(id) ||
        !text(url) || !PROJECT_URL.test(url) ||
        refs.has(ref) || keys.has(id) || urls.has(url)) fail('reference-read-failed');
    refs.set(ref, { id, url });
    keys.add(id);
    urls.add(url);
  }
  return refs;
}

function readReferenceFiles(files) {
  return files?.map(file => readResponse(file, 'reference-read-failed', 'Project'));
}

export function readSnapshotReferences(snapshot, extraFiles) {
  const dir = path.join(snapshot, 'idea/references');
  const files = [];
  if (fs.existsSync(dir)) {
    if (fs.lstatSync(dir).isSymbolicLink() || !fs.statSync(dir).isDirectory()) fail('reference-read-failed');
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      if (!name.endsWith('.json') || fs.lstatSync(file).isSymbolicLink() || !fs.statSync(file).isFile()) fail('reference-read-failed');
      files.push(file);
    }
  }
  if (extraFiles?.length) files.push(...extraFiles);
  return files.length ? readReferenceFiles(files) : undefined;
}

function checkBriefBlock(body, projectId, emptyCode) {
  let parts;
  try { parts = blocks(body); } catch { fail('brief-block-invalid'); }
  const markers = parts.filter(part => part.info === 'mono-brief');
  while (parts.length && !parts.at(-1).text.trim()) parts.pop();
  if (markers.length !== 1 || parts.pop() !== markers[0]) fail('brief-block-invalid');
  const content = markers[0].content;
  let binding;
  try { binding = JSON.parse(content); } catch { fail('brief-block-invalid'); }
  if (!uuid(binding?.project) || content.replace(/[ \t\r\n]/g, '') !== JSON.stringify({ project: binding.project }))
    fail('brief-block-invalid');
  if (binding.project !== projectId) fail('brief-block-project');
  if (!parts.some(part => part.text.trim())) fail(emptyCode);
}

function checkedProject(options) {
  const rawProject = readResponse(options['--project-read'], 'project-read-failed', 'Project');
  const proj = normalizeProjectEntity(rawProject);
  if (!proj || proj.trashed || proj.uuid !== options['--project']) fail('project-read-mismatch');
  if (!text(proj.statusName)) fail('project-status-missing');
  return proj;
}

function checkedBrief(options) {
  if (!options['--brief-draft']) fail('brief-draft-missing');
  let draft;
  try { draft = fs.readFileSync(options['--brief-draft'], 'utf8'); } catch { fail('brief-draft-unreadable'); }
  let draftParts;
  try { draftParts = blocks(draft); } catch { fail('brief-block-invalid'); }
  if (!draftParts.filter(part => part.info !== 'mono-brief').some(part => part.text.trim())) fail('brief-draft-empty');
  const rawDoc = readResponse(options['--brief-read'], 'brief-read-failed', 'Document');
  const doc = normalizeDocumentEntity(rawDoc);
  const proj = checkedProject(options);
  if (!doc || doc.trashed || !text(doc.body)) fail('brief-empty');
  if (elided(doc.body.trimEnd())) fail('brief-truncated');
  if (doc.workspaceLevel) fail('brief-unbound');
  if (doc.containerConflict) fail('brief-other-project');
  const binding = doc.projectId;
  if (!binding) fail('brief-unbound');
  if (binding !== proj.uuid || (rawDoc.projectId != null && rawDoc.projectId !== proj.uuid)) fail('brief-other-project');
  if (doc.url !== options['--brief']) fail('brief-url-mismatch');
  checkBriefBlock(doc.body, proj.uuid, 'brief-empty');
  return draft;
}

function recordIdea(options, config) {
  if (!options['--draft'] || !options['--out'] || !options['--config']) fail('read-failed');
  const draft = fs.readFileSync(options['--draft'], 'utf8'), headings = configuredHeadings(config);
  let briefDraft;
  if (!('--project' in options) && options['--brief-draft']) briefDraft = fs.readFileSync(options['--brief-draft'], 'utf8');
  const found = sections(draft, headings, true), fingerprint = ideaFingerprint(draft, headings);
  const body = BODY_KEYS.filter(key => Object.hasOwn(found, key)).map(key => {
    const content = [...found[key]];
    while (content.length && !content.at(-1).fenced && /^\r?$/.test(content.at(-1).text)) content.pop();
    return `## ${headings[key]}\n${content.map(block => block.text).join('\n')}`;
  }).join('\n\n') + '\n';
  let comment;
  if ('--project' in options) {
    if (!uuid(options['--project'])) fail('read-failed');
    const hasBrief = '--brief' in options || '--brief-read' in options || '--brief-draft' in options;
    const brief = options['--brief'];
    if (hasBrief) {
      if (!/^https:\/\/[^\s<>()`]+$/u.test(brief ?? '') || !new URL(brief).hostname) fail('read-failed');
      briefDraft = checkedBrief(options);
    } else if ('--project-read' in options) {
      checkedProject(options);
    }
    // Without --decision (a session still on the older record steps) the owner's lines are not in the file.
    const ownerText = options['--decision'] ? ownerLines(fs.readFileSync(options['--decision'], 'utf8')) : '';
    const decision = ownerText ? `${ownerText}\n\n` : '';
    const consentMode = options['--consent'] ?? 'start';
    if (!['start', 'defer'].includes(consentMode)) fail('read-failed');
    const runs = [...draft.matchAll(/`+/g)].map(match => match[0].length);
    const fence = '`'.repeat(Math.max(3, ...runs.map(length => length + 1)));
    // MONO-558: two zones. The human sentence and the owner's lines come first, the approved
    // snapshot and optional brief stay visible, the machine line sits last in the folded agent block.
    const briefLine = hasBrief ? `Бриф: ${brief}\n\n` : '';
    comment = `${ideaLead(config, consentMode === 'defer' || hasRecordQuestions(ownerText, found))}\n\n${decision}${fence}mono-idea-snapshot\n${draft}\n${fence}\n\n${briefLine}` +
      `${AGENT_FOLD}\n\`\`\`text\nmono-idea: approved project=${options['--project']} sha256=${fingerprint} consent=${consentMode}\n\`\`\`\n>>>`;
    // The brief link is outside the unchanged approval fingerprint.
    approvedRecord({ id: 'record', body: comment }, options['--project'], headings);
  }
  fs.mkdirSync(options['--out'], { recursive: true });
  fs.writeFileSync(path.join(options['--out'], 'body.md'), body);
  if (comment !== undefined) fs.writeFileSync(path.join(options['--out'], 'comment.md'), comment);
  const repo = options['--brief-draft'] ? repositoryRoot() : null;
  const warnings = options['--brief-draft'] ? lintNotes(briefDraft, repo) : [];
  const unchecked = Boolean(options['--brief-draft']) && !repo && PATH_LIKE.test(briefDraft);
  console.log(JSON.stringify({ body: path.join(options['--out'], 'body.md'),
    ...(comment !== undefined ? { comment: path.join(options['--out'], 'comment.md') } : {}), fingerprint,
    ...(warnings.length ? { warnings } : {}), ...(unchecked ? { paths: 'unchecked' } : {}) }));
}

// elidedBodies (verify only): a comment may omit body; it then cannot be the expected record.
// The fresh check over all comments keeps every body, so a newer record can never hide.
function readDump(root, raw, config, { elidedBodies = false } = {}) {
  const unwrapped = unwrapEntity(raw, 'read-failed', 'Project');
  const proj = normalizeProjectEntity(unwrapped);
  if (!proj || proj.trashed) fail('read-failed');
  if (!uuid(proj.uuid)) fail('read-failed', fieldError('id', proj.uuid, 'в project.json'));
  const headings = configuredHeadings(config);
  const project = { id: proj.uuid, createdAt: proj.createdAt, status: proj.statusName,
    body: proj.body, language: 'custom',
    ...(typeof proj.key === 'string' ? { key: proj.key } : {}),
    ...(typeof proj.url === 'string' ? { url: proj.url } : {}) };
  return { project, records: { complete: true, comments: readCommentDump(root, { elidedBodies, entityType: 'Project', entityId: proj.uuid }) }, headings };
}

function fieldError(field, value, where) {
  const missing = value === undefined || value === null || value === '';
  return `${missing ? 'нет поля' : 'некорректное поле'} ${field} ${where}`;
}

function commentLabel(item, index, pageFile) {
  const id = typeof item?.id === 'string' && item.id ? item.id : `#${index + 1}`;
  const parent = typeof item?.parentId === 'string' && item.parentId
    ? item.parentId
    : (typeof item?.parent?.id === 'string' && item.parent.id ? item.parent.id : null);
  return parent
    ? `ответа ${id} на комментарий ${parent} (${pageFile})`
    : `комментария ${id} (${pageFile})`;
}

function validateCommentItem(item, index, pageFile, { elidedBodies, requireUpdatedAt, ids }) {
  if (!object(item)) fail('read-failed', `повреждённый комментарий #${index + 1} (${pageFile})`);
  const label = commentLabel(item, index, pageFile);
  if (typeof item.id !== 'string' || !item.id) fail('read-failed', fieldError('id', item.id, `у ${label}`));
  if (ids.has(item.id)) fail('read-failed', `повторяющийся id у ${label}`);
  if (item.trashed === true) fail('read-failed');
  if (typeof item.body !== 'string' && !(elidedBodies && !Object.hasOwn(item, 'body'))) {
    fail('read-failed', fieldError('body', item.body, `у ${label}`));
  }
  if (!Number.isFinite(date(item.createdAt))) {
    fail('read-failed', fieldError('createdAt', item.createdAt, `у ${label}`));
  }
  if (requireUpdatedAt || item.updatedAt !== undefined) {
    if (!Number.isFinite(date(item.updatedAt))) {
      fail('read-failed', fieldError('updatedAt', item.updatedAt, `у ${label}`));
    }
  }
}

function validateDocumentDump(doc, file, projectId, { requireUpdatedAt = false } = {}) {
  if (!doc || doc.trashed || doc.workspaceLevel) fail('bad-record');
  if (!uuid(doc.id)) fail('bad-record', fieldError('id', doc.id, `в ${file}`));
  if (typeof doc.body !== 'string') fail('bad-record', fieldError('body', doc.body, `в ${file}`));
  if (doc.projectId !== projectId) fail('bad-record', doc.projectId ? null : fieldError('projectId', doc.projectId, `в ${file}`));
  if (requireUpdatedAt && !Number.isFinite(date(doc.updatedAt))) {
    fail('bad-record', fieldError('updatedAt', doc.updatedAt, `в ${file}`));
  }
}

export function readCommentDump(root, { elidedBodies = false, entityType = null, entityId = null } = {}) {
  const files = fs.readdirSync(root).filter(name => /^comments-.*\.json$/.test(name));
  const pages = files.filter(name => /^comments-[1-9]\d*\.json$/.test(name));
  if (!pages.length || files.length !== pages.length * 2 ||
      files.some(name => !/^comments-[1-9]\d*(?:\.request)?\.json$/.test(name))) fail('read-failed');
  const comments = [], ids = new Set();
  let previousUpdatedAt = Infinity, previousCursor, expectedOffset = 0, mode = null;
  let pinnedType = entityType, pinnedId = entityId;
  for (let n = 1; n <= pages.length; n++) {
    const pageFile = `comments-${n}.json`;
    const request = readJson(path.join(root, `comments-${n}.request.json`));
    if (!object(request)) fail('read-failed');
    const page = readJson(path.join(root, pageFile));
    if (!object(page) && !Array.isArray(page)) fail('read-failed');
    const isOldCursor = object(page) && Array.isArray(page.comments) && typeof page.hasNextPage === 'boolean';
    if (isOldCursor) {
      if (mode && mode !== 'cursor') fail('read-failed');
      mode = 'cursor';
      if (n === 1 ? Object.keys(request).length !== 0 :
        Object.keys(request).length !== 1 || !Object.hasOwn(request, 'cursor') || request.cursor !== previousCursor) fail('read-failed');
      if (page.hasNextPage !== (n < pages.length) ||
          (page.hasNextPage ? !page.comments.length || page.cursor !== page.comments.at(-1)?.id : Object.hasOwn(page, 'cursor'))) fail('read-failed');
      previousCursor = page.cursor;
      for (const [index, item] of page.comments.entries()) {
        validateCommentItem(item, index, pageFile, { elidedBodies, requireUpdatedAt: true, ids });
        if (date(item.updatedAt) > previousUpdatedAt) fail('read-failed');
        previousUpdatedAt = date(item.updatedAt);
        ids.add(item.id);
        if (typeof item.body === 'string') comments.push({ id: item.id, createdAt: item.createdAt, body: item.body });
      }
      continue;
    }
    const extracted = extractCommentsPayload(page);
    if (!extracted || !Array.isArray(extracted.comments)) fail('read-failed');
    if (extracted.incompleteReplies) fail('read-failed', `неполный список ответов replies (${pageFile})`);
    if (entityType || entityId) {
      if (!extracted.entity || extracted.entity.trashed === true) fail('read-failed');
      if (entityType && extracted.entityType !== entityType) fail('read-failed');
      if (entityId && extracted.entityId !== entityId) fail('read-failed');
    } else if (extracted.entity || extracted.entityId || extracted.entityType) {
      if (extracted.entity?.trashed === true) fail('read-failed');
      if (pinnedType === null && extracted.entityType) pinnedType = extracted.entityType;
      else if (pinnedType !== null && extracted.entityType !== pinnedType) fail('read-failed');
      if (pinnedId === null && extracted.entityId) pinnedId = extracted.entityId;
      else if (pinnedId !== null && extracted.entityId !== pinnedId) fail('read-failed');
    }
    if (extracted.mode === 'array') {
      if ((mode && mode !== 'array') || pages.length !== 1) fail('read-failed');
      if (Object.keys(request).length !== 0 && !(Object.keys(request).length === 1 && request.offset === 0)) fail('read-failed');
      mode = 'array';
    } else if (extracted.mode === 'window') {
      if ((mode && mode !== 'window') || !extracted.validWindow) fail('read-failed');
      mode = 'window';
      const reqOffset = Object.keys(request).length === 0 ? 0
        : (Object.keys(request).length === 1 && Number.isInteger(request.offset) ? request.offset : -1);
      const pageOffset = extracted.page.offset ?? 0;
      if (reqOffset !== expectedOffset || pageOffset !== expectedOffset) fail('read-failed');
      if (extracted.page.hasMore !== (n < pages.length)) fail('read-failed');
      if (extracted.page.hasMore && extracted.rawCount === 0) fail('read-failed');
      expectedOffset = pageOffset + extracted.rawCount;
      if (!extracted.page.hasMore && extracted.page.totalCount !== undefined && expectedOffset !== extracted.page.totalCount) fail('read-failed');
    } else {
      fail('read-failed');
    }
    for (const [index, item] of extracted.comments.entries()) {
      validateCommentItem(item, index, pageFile, { elidedBodies, requireUpdatedAt: false, ids });
      ids.add(item.id);
      if (typeof item.body === 'string') comments.push({ id: item.id, createdAt: item.createdAt, body: item.body });
    }
  }
  return comments;
}

function briefUrlOf(body) {
  const line = blocks(body, true).filter(block => !block.fenced).map(block => block.text)
    .find(entry => /^Бриф:(?:\s|$)/.test(entry.trim()));
  if (!line) return undefined;
  const value = line.trim().slice('Бриф:'.length).trim();
  const link = value.match(/^\[[^\]]*\]\((?:<(https:\/\/[^\s<>()`]+)>|(https:\/\/[^\s<>()`]+))\)$|^<(https:\/\/[^\s<>()`]+)>$|^https:\/\/[^\s<>()`]+$/u);
  return link ? (link[1] ?? link[2] ?? link[3] ?? link[0]) : null;
}

function verifyDump(options, config) {
  const projectId = options['--project'];
  if (!uuid(projectId) || !options['--dump'] || !options['--expect'] || !options['--config']) fail('read-failed');
  const raw = readJson(path.join(options['--dump'], 'project.json'));
  const proj = normalizeProjectEntity(unwrapEntity(raw, 'read-failed', 'Project'));
  if (!proj || proj.trashed || !uuid(proj.uuid)) fail('read-failed');
  if (proj.uuid !== projectId) return verdict('other-project', projectId);
  const { project, records, headings } = readDump(options['--dump'], raw, config, { elidedBodies: true });
  const expected = fs.readFileSync(options['--expect'], 'utf8');
  const expectedRecord = approvedRecord({ id: 'expected', createdAt: '', body: expected }, projectId, headings);
  if (!expectedRecord) return verdict('bad-record', projectId);
  const expectedBrief = briefUrlOf(expected);
  if (expectedBrief === null) return verdict('no-record', projectId);
  const sorted = [...records.comments].sort((a, b) => date(b.createdAt) - date(a.createdAt));
  let latest = null;
  for (const comment of sorted) {
    if (!comment.body.includes('mono-idea:') && !comment.body.includes('mono-idea-snapshot')) continue;
    try {
      const rec = approvedRecord(comment, projectId, headings);
      if (rec) { latest = { comment, rec }; break; }
    } catch {
      if (comment.body.split(/\r?\n/).some(line => line.trim().startsWith('mono-idea: approved project=')))
        return verdict('no-record', projectId);
    }
  }
  if (!latest || latest.rec.fingerprint !== expectedRecord.fingerprint ||
      latest.rec.consent !== expectedRecord.consent || briefUrlOf(latest.comment.body) !== expectedBrief)
    return verdict('no-record', projectId);
  const references = readReferenceFiles(options['--reference-read']);
  // Match only the latest validated machine block (fingerprint, consent, snapshot) and brief URL,
  // ignoring Linear Markdown reformatting of human prose outside fences.
  return checkIdea({ mode: 'fresh', project, records: { complete: true, comments: [latest.comment] },
    headings, since: config.ideaGate?.since ?? IDEA_GATE_DEFAULT_SINCE, references });
}

export function latestApproval(comments, marker, required, optional = []) {
  const prefix = marker.slice(0, marker.indexOf(':') + 1);
  const candidates = comments.map(comment => {
    const fenced = blocks(comment.body, true);
    const records = fenced.flatMap((block, index) => block.info === 'mono-tech-page' && marker !== 'mono-initiative: approved' ? []
      : (block.fenced ? block.content : block.text).split(/\r?\n/).map(line => line.trim())
        .filter(line => line.startsWith(prefix)).map(line => ({ line, index })));
    return { comment, records };
  }).filter(candidate => candidate.records.length)
    .sort((a, b) => date(b.comment.createdAt) - date(a.comment.createdAt));
  if (!candidates.length) return null;
  if (candidates.length > 1 && date(candidates[0].comment.createdAt) === date(candidates[1].comment.createdAt)) fail('bad-record');
  const { comment, records } = candidates[0];
  if (records.length !== 1 || !records[0].line.startsWith(marker + ' ')) fail('bad-record');
  const fenced = blocks(comment.body), record = fenced[records[0].index], fields = {};
  if (record.info !== 'text') fail('bad-record');
  for (const token of records[0].line.slice(marker.length + 1).split(' ')) {
    const match = token.match(/^([^=]+)=(.+)$/);
    if (!match || Object.hasOwn(fields, match[1]) || ![...required, ...optional].includes(match[1])) fail('bad-record');
    fields[match[1]] = match[2];
  }
  if (required.some(key => !Object.hasOwn(fields, key)) || !['owner', 'orchestrator', 'idea'].includes(fields.by)) fail('bad-record');
  return { comment, fields, fenced, record };
}

function figmaPage(text) {
  let url;
  try { url = new URL(text); } catch { return false; }
  const ids = url.searchParams.getAll('node-id');
  return url.protocol === 'https:' && ['www.figma.com', 'figma.com'].includes(url.hostname) && url.href.startsWith(`${url.origin}/design/`) &&
    text.startsWith(`${url.origin}${url.pathname}`) && /^\/design\/[A-Za-z0-9]+(\/[^/]+)?$/.test(url.pathname) && ids.length === 1 && /^\d+-\d+$/.test(ids[0]);
}

export function latestDesignApproval(comments) {
  const approval = latestApproval(comments, 'mono-design: approved',
    ['project', 'prd', 'prd-updatedAt', 'images', 'next', 'by'], ['paper', 'canvas', 'tool', 'idea']);
  if (!approval) return null;
  const d = approval.fields;
  if (Object.hasOwn(d, 'paper')) {
    if (Object.hasOwn(d, 'canvas') || Object.hasOwn(d, 'tool')) fail('bad-record');
    d.canvas = d.paper;
    d.tool = 'paper';
    delete d.paper;
  } else if (!Object.hasOwn(d, 'canvas') || !Object.hasOwn(d, 'tool')) fail('bad-record');
  if (!uuid(d.project) || !uuid(d.prd) || !Number.isFinite(date(d['prd-updatedAt'])) ||
      !/^[a-f0-9]{64}$/.test(d.images) || !['tech-evaluation', 'handoff'].includes(d.next) ||
      !/^https:\/\/[^\s]+$/.test(d.canvas) || !['paper', 'wonder', 'figma', 'page'].includes(d.tool)) fail('bad-record');
  // MONO-531: a Figma canvas names the approved page: a design-file link with exactly one node id (`node-id=0-1`).
  if (d.tool === 'figma' && !figmaPage(d.canvas)) fail('bad-record');
  return approval;
}

function approvalChain(root, config, referenceFiles) {
  let projectId = null, stage = null;
  try {
    const raw = readJson(path.join(root, 'project.json'));
    const { project, records, headings } = readDump(root, raw, config);
    projectId = project.id;
    const refs = normalizeReferences(readReferenceFiles(referenceFiles), project);
    let consentState;
    const requireIdeaConsent = record => {
      if (record.fields.idea !== undefined && !RECORD_ID.test(record.fields.idea)) fail('bad-record');
      if (record.fields.by !== 'idea' && record.fields.idea === undefined) return;
      if (consentState === undefined) {
        consentState = evaluateIdeaConsent({
          project, comments: records.comments, headings, references: refs,
          requireFresh: true, requireStart: false, tryFallbackHeadings: true,
        });
      }
      if (!consentState.consentValid) fail(consentState.code === 'stale' ? 'stale' : 'bad-record');
      if (project.status === 'Idea' || project.status === 'Canceled') fail('idea-status-blocked');
      if (record.fields.idea !== undefined && consentState.recordId !== record.fields.idea) fail('bad-record');
    };
    stage = 'mono:discovery';
    const prd = latestApproval(records.comments, 'mono-prd: approved',
      ['project', 'document', 'updatedAt', 'by'], ['next', 'design', 'idea']);
    if (prd) {
      const p = prd.fields;
      if (p.project !== projectId || !uuid(p.document) || !Number.isFinite(date(p.updatedAt)) ||
          (p.next !== undefined && !['tech-evaluation', 'handoff', 'design'].includes(p.next)) ||
          (p.design !== undefined && !['needed', 'not-needed'].includes(p.design)) ||
          (!DESIGN_ROUTE_ENABLED && (p.design !== undefined || p.next === 'design')) ||
          (p.design === 'needed' && p.next !== 'design') ||
          (p.next === 'design' && p.design !== 'needed') ||
          (p.design === 'not-needed' && p.next === 'design')) fail('bad-record');
      if (p.design === 'not-needed' && p.next === undefined) {
        const previous = latestApproval(records.comments.filter(comment => comment !== prd.comment),
          'mono-prd: approved', ['project', 'document', 'updatedAt', 'by'], ['next', 'design', 'idea']);
        if (!previous || previous.fields.project !== projectId || previous.fields.next !== undefined) fail('bad-record');
      }
      requireIdeaConsent(prd);
    }
    stage = 'mono:design';
    const design = latestDesignApproval(records.comments);
    if (design && (!DESIGN_ROUTE_ENABLED || design.fields.project !== projectId)) fail('bad-record');
    const designActive = !prd || prd.fields.design !== 'not-needed';
    if (design && designActive) requireIdeaConsent(design);
    stage = 'mono:tech-evaluation';
    const tech = latestApproval(records.comments, 'mono-tech: approved',
      ['project', 'prd', 'prd-updatedAt', 'spec', 'spec-sha256', 'page-sha256', 'by'], ['design', 'idea']);
    if (tech) {
      const t = tech.fields, pages = tech.fenced.filter(block => block.info === 'mono-tech-page');
      if ((!DESIGN_ROUTE_ENABLED && t.design !== undefined) || t.project !== projectId || !uuid(t.prd) ||
          !uuid(t.spec) || !Number.isFinite(date(t['prd-updatedAt'])) ||
          !/^[a-f0-9]{64}$/.test(t['spec-sha256']) || !/^[a-f0-9]{64}$/.test(t['page-sha256']) ||
          (t.design !== undefined && t.design !== 'none' && !RECORD_ID.test(t.design)) ||
          // MONO-558: the page stands before (new two-zone form) or after (older records) the record
          // line; the one page and its hash bind it, so a swapped page under the old hash still fails.
          pages.length !== 1 || !pages[0].content.trim() ||
          sha256(pages[0].content + '\n') !== t['page-sha256']) fail('bad-record');
      const nextAfterDesign = prd?.fields.next === 'design' && design ? design.fields.next : prd?.fields.next;
      const techActive = !prd || nextAfterDesign === 'tech-evaluation' || (prd.fields.design === undefined && Boolean(tech));
      if (techActive) requireIdeaConsent(tech);
    }
    return { projectId, prd, design, tech };
  } catch (error) {
    const code = ['stale', 'idea-status-blocked', 'reference-read-failed'].includes(error.code) ? error.code : 'bad-record';
    return { ok: false, code, ...(error.detail ? { detail: error.detail } : {}), projectId, stage };
  }
}

function checkRouteDump(root, config, _repo, _designDir, referenceFiles) {
  const chain = approvalChain(root, config, referenceFiles);
  if (chain.code) return chain;
  const { projectId, prd, design, tech } = chain, requiredRecords = [];
  let next = prd?.fields.next ?? 'handoff';
  if (next === 'design') {
    requiredRecords.push('design');
    if (design) next = design.fields.next;
  }
  if (next === 'tech-evaluation' || (prd?.fields.design === undefined && tech)) requiredRecords.push('tech');
  if (tech && next !== 'design') next = 'handoff';
  return { ok: true, code: 'pass', projectId, requiredRecords, next,
    records: { prd: prd?.comment.id ?? null, design: prd?.fields.next === 'design' ? design?.comment.id ?? null : null,
      tech: requiredRecords.includes('tech') ? tech?.comment.id ?? null : null } };
}

function checkTechDump(root, config, _repo, _designDir, referenceFiles) {
  const chain = approvalChain(root, config, referenceFiles);
  if (chain.code) return chain;
  const { projectId, prd: approval, design, tech } = chain;
  try {
    if (!tech) return { ok: false, code: 'no-record', projectId };
    if (!approval) fail('bad-record');
    const t = tech.fields, p = approval.fields;
    const prd = normalizeDocumentEntity(unwrapEntity(readJson(path.join(root, 'prd.json')), 'bad-record', 'Document'));
    const spec = normalizeDocumentEntity(unwrapEntity(readJson(path.join(root, 'tech-spec.json')), 'bad-record', 'Document'));
    validateDocumentDump(prd, 'prd.json', projectId, { requireUpdatedAt: true });
    validateDocumentDump(spec, 'tech-spec.json', projectId);
    let code = 'pass';
    if (t.prd !== p.document || prd.id !== p.document || t['prd-updatedAt'] !== p.updatedAt || prd.updatedAt !== p.updatedAt ||
        (p.design !== undefined && date(tech.comment.createdAt) <= date(approval.comment.createdAt)))
      code = 'stale-prd';
    else if ((t.design ?? 'none') !== (p.design === 'not-needed' ? 'none' : (design?.comment.id ?? 'none'))) code = 'stale-design';
    else if (spec.id !== t.spec || sha256(spec.body) !== t['spec-sha256']) code = 'stale-spec';
    return { ok: code === 'pass', code, projectId, recordId: tech.comment.id, documentId: spec.id };
  } catch (error) { return { ok: false, code: 'bad-record', ...(error.detail ? { detail: error.detail } : {}), projectId, stage: 'mono:tech-evaluation' }; }
}

export function initiativeBody(raw) {
  if (typeof raw === 'string') return raw;
  const unwrapped = unwrapEntity(raw, 'bad-record');
  if (!object(unwrapped) || unwrapped.trashed === true) fail('bad-record');
  const type = entityTypeOf(unwrapped);
  if (type === 'Initiative') {
    const init = normalizeInitiativeEntity(unwrapped);
    if (!init || typeof init.body !== 'string') fail('bad-record');
    return init.body;
  }
  if (type === 'Document') {
    const doc = normalizeDocumentEntity(unwrapped);
    if (!doc || typeof doc.body !== 'string') fail('bad-record');
    return doc.body;
  }
  if (type) fail('bad-record');
  if (typeof unwrapped.description === 'string') return unwrapped.description;
  if (typeof unwrapped.content === 'string') return unwrapped.content;
  fail('bad-record');
}

export function initiativeFingerprint(input) {
  const markdown = typeof input === 'string' ? input : initiativeBody(input);
  if (typeof markdown !== 'string') fail('bad-record');
  const normalized = markdown.replace(/\r\n/g, '\n').split('\n')
    .filter(line => !/^[ \t]*Заведён:/.test(line))
    .map(line => line.replace(/[ \t]+$/, '').replace(/^([ \t]*)[*+-][ \t]+/, '$1* ')).join('\n')
    .replace(/<(project|issue)\b((?:"[^"]*"|'[^']*'|[^"'<>/])*)(?:\/>|>[\s\S]*?<\/\1\s*>)/g, (_tag, _kind, attributes) => {
      const ids = [...attributes.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)]
        .filter(match => match[1] === 'id');
      const id = ids[0]?.[2] ?? ids[0]?.[3];
      if (ids.length !== 1 || !uuid(id)) fail('bad-record');
      return id;
    });
  return sha256(unwrapLinkAngles(normalized).replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, ''));
}

function checkInitiativeDump(root) {
  let initiativeId = null;
  try {
    const rawInit = unwrapEntity(readJson(path.join(root, 'initiative.json')), 'bad-record', 'Initiative');
    const isNewInit = rawInit && (rawInit.entityName === 'Initiative' || rawInit.type === 'Initiative');
    const initiative = normalizeInitiativeEntity(rawInit);
    initiativeId = isNewInit ? (initiative?.id ?? null) : (rawInit?.uuid ?? null);
    if (!initiative || initiative.trashed || !uuid(initiativeId) || typeof initiative.body !== 'string' ||
        typeof initiative.status !== 'string' || !initiative.status ||
        (!isNewInit && typeof rawInit?.status !== 'string')) fail('bad-record');
    const approval = latestApproval(readCommentDump(root, { entityType: 'Initiative', entityId: initiativeId }), 'mono-initiative: approved',
      ['initiative', 'by'], ['brief-sha256', 'decision', 'decision-sha256']);
    if (!approval) return { ok: false, code: 'no-record', initiativeId };
    const a = approval.fields;
    if (a.by !== 'owner' || a.initiative !== initiativeId ||
        !approval.record.content.split(/\r?\n/)[0].trim().startsWith('mono-initiative: approved ')) fail('bad-record');
    const hashFields = ['brief-sha256', 'decision', 'decision-sha256'];
    const presentHashFields = hashFields.filter(key => Object.hasOwn(a, key));
    if (presentHashFields.length === 0) {
      return { ok: true, code: 'pass', initiativeId, recordId: approval.comment.id };
    }
    if (presentHashFields.length !== hashFields.length || !uuid(a.decision) ||
        !/^[a-f0-9]{64}$/.test(a['brief-sha256']) || !/^[a-f0-9]{64}$/.test(a['decision-sha256'])) fail('bad-record');
    const raw = readJson(path.join(root, 'decision.json'));
    const documents = Array.isArray(raw?.documents) ? raw.documents
      : Array.isArray(raw?.entities) ? raw.entities.filter(d => entityTypeOf(d) === 'Document')
      : [raw];
    const matches = documents.filter(doc => doc?.id === a.decision);
    if (matches.length > 1) fail('bad-record');
    const rawDecision = matches[0] ?? (documents.length === 1 ? documents[0] : null);
    if (rawDecision && entityTypeOf(rawDecision) && entityTypeOf(rawDecision) !== 'Document') fail('bad-record');
    const decision = normalizeDocumentEntity(rawDecision);
    if (!decision || decision.trashed || !uuid(decision.id) || typeof decision.body !== 'string' || decision.workspaceLevel ||
        decision.initiativeId !== initiativeId) fail('bad-record');
    const briefSha256 = initiativeFingerprint(initiative.body), decisionSha256 = initiativeFingerprint(decision.body);
    const code = briefSha256 !== a['brief-sha256'] ? 'stale-brief' :
      decision.id !== a.decision || decisionSha256 !== a['decision-sha256'] ? 'stale-decision' : 'pass';
    return { ok: code === 'pass', code, initiativeId, recordId: approval.comment.id,
      documentId: decision.id, briefSha256, decisionSha256 };
  } catch (error) { return { ok: false, code: 'bad-record', ...(error.detail ? { detail: error.detail } : {}), initiativeId }; }
}

export function designProductDirectory(config, repository, designRoot = designHome()) {
  if (typeof config.projectName !== 'string' || !config.projectName.trim() || !repository) fail('bad-record');
  const slug = config.projectName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!slug) fail('bad-record');
  const first = productFolder(designRoot, currentProduct(slug));
  for (let n = 1; ; n++) {
    const directory = first + (n === 1 ? '' : `-${n}`);
    const memory = path.join(directory, 'memory.md');
    if (!fs.existsSync(memory)) return directory;
    if (fs.readFileSync(memory, 'utf8').split(/\r?\n/)[0] === `Репозиторий: ${repository}`) return directory;
  }
}

function checkDesignDump(root, config, repository, designDir = null, referenceFiles) {
  const chain = approvalChain(root, config, referenceFiles);
  if (chain.code) return chain;
  const { projectId, prd: approval, design } = chain;
  try {
    if (!design) return { ok: false, code: 'no-record', projectId };
    if (!approval) fail('bad-record');
    if (designDir !== null && (typeof designDir !== 'string' || !path.isAbsolute(designDir))) fail('bad-record');
    const d = design.fields, p = approval.fields, prd = normalizeDocumentEntity(unwrapEntity(readJson(path.join(root, 'prd.json')), 'bad-record', 'Document'));
    validateDocumentDump(prd, 'prd.json', projectId, { requireUpdatedAt: true });
    if (d.prd !== p.document || prd.id !== p.document || d['prd-updatedAt'] !== p.updatedAt || prd.updatedAt !== p.updatedAt ||
        date(design.comment.createdAt) <= date(approval.comment.createdAt))
      return { ok: false, code: 'stale-prd', projectId, recordId: design.comment.id };
    const designRoot = designDir !== null ? path.resolve(designDir) : designHome();
    const stopAt = designDir !== null ? path.dirname(designRoot) : path.dirname(path.dirname(designRoot));
    const directory = path.join(designProductDirectory(config, repository, designRoot), 'approved', projectId, d.images.slice(0, 12));
    let images;
    try {
      // The files themselves are checked by designArtifactNames. Reject linked
      // directories too, including approved/<project> and its version.
      for (let entry = directory; entry !== stopAt; entry = path.dirname(entry)) {
        if (fs.lstatSync(entry).isSymbolicLink()) fail('stale-images');
        if (entry === path.dirname(entry)) break;
      }
      images = designArtifactFingerprint(directory, designArtifactNames(directory));
    } catch {
      const detail = fs.existsSync(directory) ? 'архив изменился' : 'архива нет';
      return { ok: false, code: 'stale-images', detail, projectId, recordId: design.comment.id };
    }
    const code = images === d.images ? 'pass' : 'stale-images';
    return { ok: code === 'pass', code, ...(code === 'pass' ? {} : { detail: 'архив изменился' }), projectId, recordId: design.comment.id, directory, tool: d.tool };
  } catch (error) { return { ok: false, code: 'bad-record', ...(error.detail ? { detail: error.detail } : {}), projectId, stage: 'mono:design' }; }
}

function approvalMain(command, argv) {
  let result;
  try {
    const options = {};
    const allowed = command === 'design' ? ['--mode', '--dump', '--config', '--design-dir'] : ['--mode', '--dump', '--config'];
    while (argv.length) {
      const key = argv.shift();
      if (['route', 'design', 'tech'].includes(command) && key === '--reference-read') {
        if (!argv.length || argv[0].startsWith('--')) fail('reference-read-failed');
        (options[key] ??= []).push(argv.shift());
        continue;
      }
      if (!allowed.includes(key) || key in options || !argv.length) fail('bad-record');
      options[key] = argv.shift();
    }
    if (options['--mode'] !== 'fresh' || !options['--dump']) fail('bad-record');
    if (options['--design-dir'] !== undefined && !path.isAbsolute(options['--design-dir'])) fail('bad-record');
    const check = { route: checkRouteDump, tech: checkTechDump, design: checkDesignDump, initiative: checkInitiativeDump }[command];
    const configFile = options['--config'];
    result = check(options['--dump'], configFile ? readConfigFile(configFile) : {},
      configFile ? path.dirname(path.dirname(path.resolve(configFile))) : null,
      command === 'design' ? (options['--design-dir'] ?? null) : undefined,
      options['--reference-read']);
  } catch (error) {
    result = { ok: false, code: error.code === 'reference-read-failed' ? 'reference-read-failed' : 'bad-record',
      ...(error.detail ? { detail: error.detail } : {}),
      [command === 'initiative' ? 'initiativeId' : 'projectId']: null };
  }
  const reasons = { 'no-record': `нет записи mono-${command}; нужен этап ${command === 'initiative' ? '«Идея»' : command === 'design' ? 'Design' : 'Tech Evaluation'}`,
    'stale-brief': 'описание инициативы изменилось с момента прежней записи; нужно ли новое согласие, решает «Апдейт инициативы»',
    'stale-decision': 'решение инициативы изменилось с момента прежней записи; нужно ли новое согласие, решает «Апдейт инициативы»',
    'stale-prd': 'PRD изменился; нужна новая запись этапа', 'stale-spec': 'тело Tech Spec изменилось; нужен Tech Evaluation',
    'stale-images': result.detail + '. Нужен Design', 'stale-design': 'запись дизайна сменилась; нужен Tech Evaluation',
    'stale': 'описание идеи изменилось; нужно новое утверждение в Idea',
    'idea-status-blocked': 'проект в статусе Idea или отменён; нужен переход этапа до старта',
    'reference-read-failed': BRIEF_ERRORS['reference-read-failed'],
    'bad-record': result.detail ? `запись или ответы Linear неполны либо повреждены: ${result.detail}` : 'запись или ответы Linear неполны либо повреждены' };
  console.log(result.ok ? 'Готово' : `Стоп: ${reasons[result.code]}${result.stage ? '; ' + result.stage : ''}`);
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
}

const VERIFY_REASONS = {
  'no-record': 'комментарий из --expect не найден; прочитайте запись и все страницы комментариев заново',
  'other-project': 'проект или запись относятся к другому проекту; проверьте UUID и ответы Linear',
  'bad-record': 'запись повреждена; подготовьте и опубликуйте комментарий заново через record',
  'missing-heading': 'нет нужного заголовка второго уровня; проверьте язык и одобренную версию',
  'duplicate-heading': 'заголовок повторён; устраните повтор и проверьте одобренную версию',
  'unsupported-format': 'формат текста не поддерживается; оставьте известные разделы описания без текста вне них, таблиц и вложенных списков',
  'bad-since': 'в пакете не задана корректная дата начала проверки; исправьте установку или настройку',
  'reference-read-failed': BRIEF_ERRORS['reference-read-failed'],
  'read-failed': 'ответы Linear, страницы или настройки неполны либо повреждены; сохраните проект и все страницы заново',
};
function authoringMain(argv) {
  const command = argv.shift(), options = {};
  let result, detail = null;
  try {
    const allowed = { record: ['--project', '--draft', '--brief', '--brief-draft', '--brief-read', '--project-read', '--decision', '--consent', '--config', '--out'],
      verify: ['--project', '--dump', '--expect', '--config'], helper: ['--host', '--config'] }[command];
    while (argv.length) {
      const key = argv.shift();
      if (command === 'verify' && key === '--reference-read') {
        if (!argv.length || argv[0].startsWith('--')) fail('reference-read-failed');
        (options[key] ??= []).push(argv.shift());
        continue;
      }
      if (!allowed.includes(key) || key in options || !argv.length || argv[0].startsWith('--')) fail('read-failed');
      options[key] = argv.shift();
    }
    const config = options['--config'] && !noProductSettings(options['--config']) ? readSettings({ file: options['--config'], overlay: command === 'helper' }).merged : {};
    validateIdeaGate(config.ideaGate, config.languages?.linear);
    if (command === 'record') return recordIdea(options, config);
    if (command === 'helper') {
      if (!CHAT_HOSTS.includes(options['--host'])) fail('read-failed');
      // Preserve the inspect-only route and fingerprint. Launches use agent-launch.mjs check/scout.
      const target = { host: options['--host'], packRoot: path.resolve(import.meta.dirname, '..') };
      const launched = launchConfig(config, 'scout', target);
      const route = roleRoute('scout', launched, target);
      console.log(JSON.stringify({ ...route, fingerprint: digest({ route, configDigest: digest(launched) }) }));
      return;
    }
    result = verifyDump(options, config);
  } catch (error) {
    const briefError = command === 'record' && Object.hasOwn(BRIEF_ERRORS, error.code);
    result = verdict(briefError || ['bad-since', 'other-project', 'bad-record', 'missing-heading', 'duplicate-heading', 'unsupported-format', 'reference-read-failed'].includes(error.code)
      ? error.code : 'read-failed', options['--project'] ?? null);
    detail = error.detail ?? null;
  }
  const pass = result.code === 'pass';
  if (['record', 'verify'].includes(command)) {
    console.log(pass ? 'Готово' : result.code === 'stale' ? 'Нужно новое утверждение: тело проекта изменилось; покажите владельцу текущую версию'
      : command === 'record' && BRIEF_ERRORS[result.code] ? `Стоп: ${BRIEF_ERRORS[result.code]}. Прочитайте бриф и проект из Linear заново после записи и повторите команду.`
      : `Стоп: ${VERIFY_REASONS[result.code] ?? VERIFY_REASONS['read-failed']}${detail ? ': ' + detail : ''}`);
    console.log(JSON.stringify(result));
  } else console.log(`idea-gate: fail: ${result.code} project=${result.projectId}`);
  process.exitCode = pass ? 0 : 1;
}

// Research document readability limits (words) for the human reader: phone-scannable
// top summary with unconstrained deep analysis and Markdown tables below. Advisory for
// the stage agent before writing and after read-back; never part of the research gate.
export const RESEARCH_DRAFT_LIMITS = { lead: 25, summary: 150, paragraph: 80, heading: 12, source: 45 };
const RESEARCH_DRAFT_MARKERS = {
  ru: { from: 'Откуда', fact: 'Ф', advice: 'Совет', sources: 'Источники', next: 'Для Discovery' },
  en: { from: 'From', fact: 'F', advice: 'Advice', sources: 'Sources', next: 'For Discovery' },
};
// Linear read-back turns a project or issue link into a chip carrying its full name;
// like a link, a chip is not reader prose and counts as no words.
const stripUrls = text => text.replace(/<?https?:\/\/[^\s>)]+>?/g, ' ');
const countWords = text => (stripUrls(text.replace(/<(project|issue|document|initiative|user)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<\/?[a-z][^>]*>/gi, ' ')).match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? []).length;
// A day.month date without its year (19.10 instead of 19.10.2026).
const shortDate = /(?<!\p{N}|\p{N}\.)(?:0?[1-9]|[12]\d|3[01])\.(?:0[1-9]|1[0-2])(?!\p{N}|\.\p{N})/u;

export function lintResearchDraft(markdown, { language = 'ru', project } = {}) {
  const marker = RESEARCH_DRAFT_MARKERS[language];
  if (!marker || typeof markdown !== 'string') fail('read-failed');
  const findings = [], warnings = [];
  const add = (kind, extra = {}) => findings.push({ kind, ...extra });
  const warn = (kind, extra = {}) => warnings.push({ kind, ...extra });
  let parts;
  try { parts = blocks(markdown); } catch { return { ok: false, measures: {}, findings: [{ kind: 'unclosed-fence' }], warnings: [] }; }
  const lines = [];
  let lineNo = 1, record;
  for (const part of parts) {
    if (part.fenced) {
      if (part.info === 'mono-research') record ??= [];
      if (part.info === 'mono-research') record.push({ part, line: lineNo });
    } else {
      // Normalize Linear's Markdown escapes only in prose; fenced JSON stays literal.
      const raw = part.text.replace(/\r$/, '');
      lines.push({ text: raw.replace(/\\([[\]_*#>`|])/g, '$1'), raw, line: lineNo });
    }
    lineNo += part.text.split('\n').length;
  }
  const last = [...parts].reverse().find(part => part.fenced || part.text.trim());
  let outcome;
  if (!record || record.length !== 1) add('block-count', { value: record?.length ?? 0 });
  else {
    const [{ part, line }] = record;
    if (last !== part) add('block-not-last', { line });
    if (!/^(`{3,}|~{3,})/.test(part.text)) add('block-indented', { line });
    try {
      const value = JSON.parse(part.content);
      outcome = value?.outcome;
      if (!object(value) || !uuid(value.project) || !['ready', 'hold', 'not-required'].includes(value.outcome) ||
          (value.reason !== null && typeof value.reason !== 'string') || typeof value.interface !== 'boolean' ||
          (['hold', 'not-required'].includes(value.outcome) && (typeof value.reason !== 'string' || !value.reason.trim())))
        add('bad-record', { line });
      else if (project && value.project !== project) add('other-project', { line });
    } catch { add('bad-record', { line }); }
  }
  const evidence = new RegExp(`^(?:[*+-][ \\t]+)?${marker.from}:\\s`, 'u');
  const factCode = new RegExp(`(?<![\\p{L}\\p{N}])${marker.fact}(\\d+)(?![\\p{L}\\p{N}])`, 'gu');
  for (const { text: line, line: n } of lines) {
    if (line.includes('—')) warn('long-dash', { line: n });
    if (shortDate.test(stripUrls(line))) warn('short-date', { line: n });
    if (/^(?: {2,}|\t)(?:[*+-]|\d+[.)])[ \t]+/.test(line)) warn('nested-list', { line: n });
  }
  const headings = lines.map((entry, index) => ({ ...entry, index })).filter(entry => /^## /.test(entry.text));
  const leadLines = lines.slice(0, headings[0]?.index ?? lines.length).filter(entry => entry.text.trim());
  const lead = countWords(leadLines.map(entry => entry.text).join(' '));
  if (!leadLines.length) warn('lead-missing');
  else if (/ · |^\S[^:]{0,30}: .* · /.test(leadLines[0].text)) warn('lead-metadata', { line: leadLines[0].line });
  const measures = { lead, summary: 0, body: lead, longestParagraph: 0, sources: 0, codesInText: 0 };
  if (outcome === 'not-required') return { ok: !findings.length, measures, findings, warnings };
  if (lead > RESEARCH_DRAFT_LIMITS.lead) warn('lead-words', { value: lead, limit: RESEARCH_DRAFT_LIMITS.lead });
  if (headings.length < 2) { warn('sections', { value: headings.length }); return { ok: !findings.length, measures, findings, warnings }; }
  const section = i => lines.slice(headings[i].index + 1, headings[i + 1]?.index ?? lines.length);
  const summary = section(0).filter(entry => !evidence.test(entry.text));
  measures.summary = countWords(summary.map(entry => entry.text).join(' '));
  if (measures.summary > RESEARCH_DRAFT_LIMITS.summary) warn('summary-words', { value: measures.summary, limit: RESEARCH_DRAFT_LIMITS.summary });
  const sources = headings.filter(entry => entry.text.trimEnd() === `## ${marker.sources}`);
  const source = sources.length === 1 && sources[0] === headings.at(-1) ? sources[0] : null;
  // The advice line ends the part for the next stage; older documents carry it in the
  // summary. Only these two places count, and a new-place advice must say something.
  const adviceMark = `**${marker.advice}:`;
  const nextIndex = headings.findIndex(entry => entry.text.trimEnd() === `## ${marker.next}`);
  const adviceBelow = nextIndex > 0 && section(nextIndex).some(({ text }) => text.startsWith(adviceMark) &&
    text.slice(adviceMark.length).replace(/\*\*/g, '').trim());
  if (!summary.some(entry => entry.text.includes(adviceMark)) && !adviceBelow) warn('advice-missing', { line: headings[0].line });
  if (!source) warn('sources-section');
  const body = source ? lines.slice(0, source.index) : lines;
  const cited = new Set();
  let paragraph = null;
  let tableIndent = -1;
  let prevLine = null;
  const indentOf = s => /^([ \t]*)/.exec(s)[1].length;
  const listMarker = /^[ \t]*(?:[*+-]|\d+[.)])[ \t]+/;
  const splitPipeCells = raw => {
    const trimmed = raw.trim();
    if (!trimmed || !/(?<!\\)\|/.test(trimmed)) return null;
    const stripped = trimmed.replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
    return stripped.split(/(?<!\\)\|/).map(cell => cell.trim());
  };
  const isBlockInterrupt = text => !text.trim() || evidence.test(text) || /^#{1,6}[ \t]/.test(text) ||
    listMarker.test(text) || /^\s*>/.test(text);
  const tableStartIndent = idx => {
    if (idx + 1 >= body.length) return -1;
    const header = body[idx], delim = body[idx + 1];
    if (delim.line !== header.line + 1 || isBlockInterrupt(delim.text)) return -1;
    const headerRaw = header.raw.replace(listMarker, '');
    const inList = headerRaw !== header.raw;
    if (!inList && isBlockInterrupt(header.text)) return -1;
    const delimIndent = indentOf(delim.raw);
    if (inList && delimIndent === 0) return -1;
    const headerCells = splitPipeCells(headerRaw);
    const delimCells = splitPipeCells(delim.raw);
    return headerCells !== null && delimCells !== null && headerCells.length === delimCells.length &&
      delimCells.every(cell => /^:?-{1,}:?$/.test(cell)) ? delimIndent : -1;
  };
  const close = () => {
    if (paragraph && paragraph.words > RESEARCH_DRAFT_LIMITS.paragraph) warn('paragraph-words', { line: paragraph.line, value: paragraph.words, limit: RESEARCH_DRAFT_LIMITS.paragraph });
    if (paragraph) measures.longestParagraph = Math.max(measures.longestParagraph, paragraph.words);
    paragraph = null;
  };
  measures.body = 0;
  for (let i = 0; i < body.length; i++) {
    const { text: line, raw, line: n } = body[i];
    if (prevLine !== null && n !== prevLine + 1) { tableIndent = -1; close(); }
    prevLine = n;
    if (evidence.test(line)) {
      tableIndent = -1;
      close();
      for (const range of line.matchAll(new RegExp(`${marker.fact}(\\d+)(?:\\s*[–-]\\s*${marker.fact}(\\d+))?`, 'gu')))
        for (let id = Number(range[1]); id <= Number(range[2] ?? range[1]); id++) cited.add(id);
      continue;
    }
    const words = countWords(line);
    measures.body += words;
    const codes = [...line.matchAll(factCode)].length;
    if (codes) { measures.codesInText += codes; warn('fact-code-in-text', { line: n, value: codes }); }
    if (/^#{2,} /.test(line)) {
      tableIndent = -1;
      close();
      const heading = countWords(line.replace(/^#+\s+\d+\.\s*/, ''));
      if (/^### /.test(line) && heading > RESEARCH_DRAFT_LIMITS.heading) warn('heading-words', { line: n, value: heading, limit: RESEARCH_DRAFT_LIMITS.heading });
      continue;
    }
    if (!line.trim()) { tableIndent = -1; close(); continue; }
    if (tableIndent >= 0) {
      if (!isBlockInterrupt(line) && indentOf(raw) >= tableIndent && splitPipeCells(raw) !== null) continue;
      tableIndent = -1;
    }
    const startIndent = tableStartIndent(i);
    if (startIndent >= 0) { close(); tableIndent = startIndent; continue; }
    if (listMarker.test(line)) close();
    paragraph ??= { line: n, words: 0 };
    paragraph.words += words;
  }
  close();
  const sourceIds = new Set();
  const sourceLine = new RegExp(`^[*+-][ \\t]+${marker.fact}(\\d+)\\.\\s`, 'u');
  for (const { text: line, line: n } of source ? lines.slice(source.index + 1) : []) {
    const match = line.match(sourceLine);
    if (!match) continue;
    sourceIds.add(Number(match[1]));
    const words = countWords(line.replace(/\[([^\]]*)\]\(<?[^)]*>?\)/g, ' '));
    if (words > RESEARCH_DRAFT_LIMITS.source) warn('source-words', { line: n, value: words, limit: RESEARCH_DRAFT_LIMITS.source });
  }
  measures.sources = sourceIds.size;
  for (const id of sourceIds) if (!cited.has(id)) warn('fact-not-cited', { value: `${marker.fact}${id}` });
  for (const id of cited) if (!sourceIds.has(id)) warn('fact-unknown', { value: `${marker.fact}${id}` });
  return { ok: !findings.length, measures, findings, warnings };
}

function researchDraftMain(argv) {
  let result;
  try {
    const options = {};
    while (argv.length) {
      const key = argv.shift();
      if (!['--draft', '--config', '--project'].includes(key) || key in options || !argv.length || argv[0].startsWith('--')) fail('read-failed');
      options[key] = argv.shift();
    }
    if (!options['--draft'] || (options['--project'] && !uuid(options['--project']))) fail('read-failed');
    const config = options['--config'] ? readConfigFile(options['--config']) : {};
    const linear = config.languages?.linear;
    const language = ({ Russian: 'ru', English: 'en' })[linear] ?? (['ru', 'en'].includes(linear) ? linear : 'ru');
    result = lintResearchDraft(fs.readFileSync(options['--draft'], 'utf8'), { language, project: options['--project'] });
  } catch { result = { ok: false, measures: {}, findings: [{ kind: 'read-failed' }], warnings: [] }; }
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
}

function main(argv) {
  if (argv.length === 1 && argv[0] === '--help') {
    console.log(`Usage: idea-gate.mjs record --draft APPROVED --config CONFIG --out DIR [--brief-draft FILE]
       idea-gate.mjs record --draft APPROVED --config CONFIG --out DIR --project UUID [--brief URL --brief-draft FILE --brief-read FILE --project-read FILE] [--project-read FILE] [--decision FILE] [--consent start|defer]
       idea-gate.mjs verify --project UUID --dump DIR --expect COMMENT --config CONFIG [--reference-read FILE ...]
       idea-gate.mjs helper --host claude-code|codex|antigravity [--config CONFIG]
       idea-gate.mjs check --mode fresh --dump DIR --config CONFIG [--reference-read FILE ...]
       idea-gate.mjs check --mode fresh|approved --snapshot DIR [--config CONFIG]
       idea-gate.mjs research --snapshot DIR [--config CONFIG]
       idea-gate.mjs route|design|tech|initiative --mode fresh --dump DIR [--config CONFIG]
       idea-gate.mjs research-draft --draft FILE [--config CONFIG] [--project UUID]
       idea-gate.mjs fingerprint --snapshot FILE [--config CONFIG]
Dump: project.json and comments-N.json are raw Linear responses (N=1,2,...).
Each response needs comments-N.request.json: {} for page 1, {"offset":N} thereafter
(N = comments already read; older dumps with "cursor" are still accepted). Include every page.
route validates all record fields before selecting requiredRecords in the active Design chain.
design reads raw prd.json and the immutable PNG and composition files under ~/.mono/design/;
--config supplies projectName and its repository location.
tech also reads raw prd.json and tech-spec.json: id, content, project.id (or projectId),
and PRD updatedAt. It hashes the exact spec content and mono-tech-page lines with final LF.
initiative reads initiative.json (RetrieveEntities for Initiative with projects, status),
decision.json (RetrieveEntities for Document or ListDocuments) and the complete comments-N pages/requests.
It binds the latest owner mono-initiative record by createdAt to normalized read-back bodies:
drop Заведён lines, replace project/issue tags by id, unify link angles/list markers,
strip trailing whitespace and collapse blank runs. Entity updatedAt is not a version.
Only the fields the script reads are needed: project id, createdAt, status.name, content;
per page comments window/items; per comment id, createdAt, updatedAt and body.
verify accepts comments without body (they cannot match --expect); check --dump needs every body.
record refuses unrecognized sections or text outside the known sections before writing files.
With --project and --brief, supply the HTTPS Brief URL, original draft and full RetrieveEntities Document and Project JSON responses; without --brief, the comment omits the Brief line.
record --brief-draft (with or without --project) adds advisory "warnings" for long dashes and
repository paths that do not exist: blob/tree links on the branch they name (local or origin/),
backticked paths in the checkout holding the current directory. Outside a checkout, drafts with
such paths add "paths":"unchecked".
research-draft prints {ok, measures, findings, warnings} for a Research document draft or its read-back:
length, phrasing and formatting checks are advisory warnings (ok: true, exit 0);
only a missing, misplaced, invalid or foreign mono-research block (or read-failed) is a finding (ok: false, exit 1).`);
    return;
  }
  if (argv[0] === 'research-draft') return researchDraftMain(argv.slice(1));
  if (['route', 'design', 'tech', 'initiative'].includes(argv[0])) return approvalMain(argv[0], argv.slice(1));
  if (['record', 'verify', 'helper'].includes(argv[0])) return authoringMain(argv);
  const research = argv[0] === 'research';
  let projectId = null, result;
  try {
    const command = argv.shift(), options = {};
    while (argv.length) {
      const key = argv.shift();
      if (command === 'check' && key === '--reference-read') {
        if (!argv.length || argv[0].startsWith('--')) fail('reference-read-failed');
        (options[key] ??= []).push(argv.shift());
        continue;
      }
      if (!['--mode', '--snapshot', '--dump', '--config'].includes(key) || key in options || !argv.length) fail('read-failed');
      options[key] = argv.shift();
    }
    if (research) {
      if (!options['--snapshot'] || options['--dump'] || options['--mode']) fail('read-failed');
      result = checkResearchSnapshot(options['--snapshot'], options['--config'] ? readConfigFile(options['--config']) : {});
      console.log(`research-gate: ${result.ok ? 'pass' : 'fail'}: ${result.code} project=${result.projectId}`);
      process.exitCode = result.ok ? 0 : 1;
      return;
    }
    if (Boolean(options['--snapshot']) === Boolean(options['--dump'])) fail('read-failed');
    const snapshot = options['--snapshot'];
    const raw = options['--dump'] ? readJson(path.join(options['--dump'], 'project.json')) : undefined;
    const project = command === 'check' && snapshot ? optionalJson(path.join(snapshot, 'idea/project.json')) : undefined;
    const rawProj = raw ? normalizeProjectEntity(Array.isArray(raw.entities) && raw.entities.length === 1 ? raw.entities[0] : raw) : null;
    projectId = rawProj?.uuid ?? project?.id ?? null;
    if (options['--dump'] && (command !== 'check' || options['--mode'] !== 'fresh' || !options['--config'])) fail('read-failed');
    const config = options['--config'] ? readConfigFile(options['--config']) : {};
    try { validateIdeaGate(config.ideaGate, config.languages?.linear); } catch (error) {
      fail(error.code === 'bad-since' ? 'bad-since' : 'read-failed');
    }
    if (command === 'fingerprint') {
      const language = { Russian: 'ru', English: 'en' }[config.languages?.linear] ?? 'ru';
      result = verdict('pass', null, null, ideaFingerprint(fs.readFileSync(snapshot, 'utf8'),
        config.ideaGate?.headings ? headingDictionary(config.ideaGate.headings, config.languages?.linear) : language));
    } else if (command === 'check') {
      const since = config.ideaGate?.since ?? IDEA_GATE_DEFAULT_SINCE;
      // Before release a configured cutoff is required even on the projectless lane.
      if (!Number.isFinite(date(since, true))) fail('bad-since');
      if (options['--dump']) {
        const input = readDump(options['--dump'], raw, config);
        result = checkIdea({ ...input, mode: 'fresh', since, references: readReferenceFiles(options['--reference-read']) });
      } else {
        const lane = optionalJson(path.join(snapshot, 'issue-only.json'));
        const approval = optionalJson(path.join(snapshot, 'approval.json'));
        if (approval !== undefined) approval.body = fs.readFileSync(path.join(snapshot, 'approval.md'), 'utf8');
        const references = project ? readSnapshotReferences(snapshot, options['--reference-read'])
          : (options['--reference-read'] ? readReferenceFiles(options['--reference-read']) : undefined);
        result = checkIdea({ mode: options['--mode'], project, since, references,
          records: project ? readJson(path.join(snapshot, 'idea/idea-records.json')) : undefined,
          approval, headings: config.ideaGate?.headings
            ? headingDictionary(config.ideaGate.headings, config.languages?.linear ?? project?.language)
            : (config.languages?.linear ? configuredHeadings(config) : undefined), issueOnlySeam: lane?.seam,
          issueContext: optionalJson(path.join(snapshot, 'issue-context.json')) });
      }
    } else fail('read-failed');
  } catch (error) {
    result = verdict(['bad-since', 'missing-heading', 'duplicate-heading', 'unsupported-format', 'reference-read-failed'].includes(error.code) ? error.code : 'read-failed', projectId);
  }
  console.log(`${research ? 'research-gate' : 'idea-gate'}: ${result.ok ? 'pass' : 'fail'}: ${result.code} project=${result.projectId}`);
  if (result.ok) console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
}

if (isMain(import.meta.url)) main(process.argv.slice(2));

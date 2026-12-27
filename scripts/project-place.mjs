#!/usr/bin/env node
// MONO-1275: where a project goes, Mac or Capy. One human line in a project comment; the latest one wins, none means Mac.
import { isMain, readJson } from './runtime.mjs';
import { extractCommentsPayload } from './linear-tools.mjs';

export const PLACE_LINES = Object.freeze({ capy: 'Проект идёт в Capy.', mac: 'Проект идёт на Mac.' });
const PLACES = new Map(Object.entries(PLACE_LINES).map(([place, line]) => [line, place]));
const INDENTED_CODE = /^(?: {4}| {0,3}\t)/u;
const NON_PARAGRAPH = /^ {0,3}(?:>|#{1,6}(?:[ \t]|$)|(?:\*[ \t]*){3,}$|(?:-[ \t]*){3,}$|(?:_[ \t]*){3,}$)/u;

// A fence closes only on the same mark at least as long, as in idea-gate.mjs.
// An indented code block (4+ spaces or a tab in columns 1-4) never interrupts a paragraph.
function lastPlaceLine(body) {
  let fence = null, inParagraph = false, found = null;
  for (const raw of String(body ?? '').split(/\r?\n/u)) {
    if (fence) {
      const close = raw.match(/^ {0,3}(`+|~+)[ \t]*$/u)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = null;
      continue;
    }
    if (/^[ \t]*$/u.test(raw)) { inParagraph = false; continue; }
    const open = raw.match(/^ {0,3}(`{3,}|~{3,})(.*)$/u);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = open[1];
      inParagraph = false;
      continue;
    }
    if (INDENTED_CODE.test(raw) && !inParagraph) continue;
    inParagraph = !NON_PARAGRAPH.test(raw);
    if (inParagraph && PLACES.has(raw.trim())) found = raw.trim();
  }
  return found;
}

export function projectPlace(comments = []) {
  const ordered = comments.map((comment, index) => ({ comment, index, time: Date.parse(comment?.createdAt) }))
    .sort((a, b) => (Number.isFinite(a.time) && Number.isFinite(b.time) ? a.time - b.time : 0) || a.index - b.index);
  let place = { place: 'mac', line: null, commentId: null, createdAt: null };
  for (const { comment } of ordered) {
    const line = lastPlaceLine(comment?.body);
    if (line) place = { place: PLACES.get(line), line, commentId: comment.id ?? null, createdAt: comment.createdAt ?? null };
  }
  return place;
}

export function placeFromFiles(files) {
  const seen = new Map(), pages = [];
  let entityId = null;
  for (const file of files) {
    const extracted = extractCommentsPayload(readJson(file));
    if (!extracted) throw new Error(`${file}: нет комментариев проекта в ответе Linear`);
    const entityType = extracted.entityType ?? (extracted.issueId || extracted.issueKey ? 'Issue' : null);
    if (entityType && entityType !== 'Project') {
      throw new Error(`${file}: в ответе Linear не проект, а ${entityType}`);
    }
    if (extracted.entityId) {
      if (entityId && extracted.entityId !== entityId) {
        throw new Error(`${file}: страницы комментариев относятся к разным проектам (${entityId} и ${extracted.entityId})`);
      }
      entityId = extracted.entityId;
    }
    if (extracted.incompleteReplies) {
      throw new Error(`${file}: неполный ответ Linear (у ответов replies есть ещё страницы), передай остальные страницы комментариев`);
    }
    pages.push(extracted);
    for (const comment of extracted.comments) seen.set(comment.id ?? `${file}#${seen.size}`, comment);
  }
  const windows = pages.filter(p => p.mode === 'window');
  if (windows.length) {
    const ordered = [...windows].sort((a, b) => (a.page.offset ?? 0) - (b.page.offset ?? 0));
    let covered = 0;
    for (const entry of ordered) {
      const offset = entry.page.offset ?? 0;
      if (!entry.validWindow || offset > covered) {
        throw new Error('неполный ответ Linear: пропущена часть страниц комментариев, передай все страницы с начала');
      }
      covered = Math.max(covered, offset + entry.rawCount);
    }
    if (ordered.at(-1).page.hasMore) {
      throw new Error('неполный ответ Linear (hasMore: true): передай остальные страницы комментариев');
    }
  }
  const cursors = pages.filter(p => p.mode === 'cursor');
  if (cursors.length && cursors.every(p => p.hasNextPage)) {
    throw new Error('неполный ответ Linear (hasNextPage: true): передай остальные страницы комментариев');
  }
  return projectPlace([...seen.values()]);
}

if (isMain(import.meta.url)) {
  const files = process.argv.slice(2);
  if (!files.length) {
    console.error('usage: project-place.mjs <ответ RetrieveEntities проекта с комментариями> [ещё страницы]');
    process.exit(2);
  }
  try { console.log(JSON.stringify(placeFromFiles(files))); }
  catch (error) { console.error(error.message); process.exit(1); }
}

#!/usr/bin/env node
// MONO-1275: where a project goes, Mac or Capy. One human line in a project comment; the latest one wins, none means Mac.
import { isMain, readJson } from './runtime.mjs';
import { extractCommentsPayload } from './linear-tools.mjs';

export const PLACE_LINES = Object.freeze({ capy: 'Проект идёт в Capy.', mac: 'Проект идёт на Mac.' });
const PLACES = new Map(Object.entries(PLACE_LINES).map(([place, line]) => [line, place]));

// A fence closes only on the same mark at least as long, as in idea-gate.mjs.
function lastPlaceLine(body) {
  let fence = null, found = null;
  for (const raw of String(body ?? '').split(/\r?\n/u)) {
    if (fence) {
      const close = raw.match(/^ {0,3}(`+|~+)[ \t]*$/u)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = null;
      continue;
    }
    const open = raw.match(/^ {0,3}(`{3,}|~{3,})(.*)$/u);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) fence = open[1];
    else if (PLACES.has(raw.trim())) found = raw.trim();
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
  const seen = new Map();
  for (const file of files) {
    const extracted = extractCommentsPayload(readJson(file));
    if (!extracted) throw new Error(`${file}: нет комментариев проекта в ответе Linear`);
    for (const comment of extracted.comments) seen.set(comment.id ?? `${file}#${seen.size}`, comment);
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

import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PLACE_LINES, projectPlace } from './project-place.mjs';

const script = path.join(import.meta.dirname, 'project-place.mjs');
const comment = (id, createdAt, body) => ({ id, createdAt, body });
const idea = comment('c0', '2026-12-20T10:00:00Z', 'Решение владельца: да.\nВедёт оркестратор.');

test('no place line: the project goes on Mac as before', () => {
  assert.deepEqual(projectPlace([idea]), { place: 'mac', line: null, commentId: null, createdAt: null });
  assert.equal(projectPlace([]).place, 'mac');
});

test('«Проект идёт в Capy.» hands the project to Captain', () => {
  const result = projectPlace([idea, comment('c1', '2026-12-21T10:00:00Z', 'Слова владельца: «передай в Capy».\n' + PLACE_LINES.capy + '\nОсталось: MONO-2.')]);
  assert.deepEqual(result, { place: 'capy', line: 'Проект идёт в Capy.', commentId: 'c1', createdAt: '2026-12-21T10:00:00Z' });
});

test('«Проект идёт на Mac.» keeps the project on Mac', () => {
  assert.deepEqual(projectPlace([idea, comment('c1', '2026-12-21T10:00:00Z', PLACE_LINES.mac)]),
    { place: 'mac', line: 'Проект идёт на Mac.', commentId: 'c1', createdAt: '2026-12-21T10:00:00Z' });
});

test('two lines in a row: the latest one wins, whatever order Linear returns', () => {
  const capy = comment('c1', '2026-12-21T10:00:00Z', PLACE_LINES.capy);
  const mac = comment('c2', '2026-12-22T10:00:00Z', ' ' + PLACE_LINES.mac + ' ');
  assert.equal(projectPlace([idea, capy, mac]).place, 'mac');
  assert.equal(projectPlace([mac, capy, idea]).place, 'mac');
  assert.equal(projectPlace([comment('c3', '2026-12-23T10:00:00Z', PLACE_LINES.mac + '\n' + PLACE_LINES.capy)]).place, 'capy');
  // Quotes, fenced snapshots and the lead lines answer other questions.
  assert.equal(projectPlace([capy, comment('c4', '2026-12-24T10:00:00Z', '> Проект идёт на Mac.\n«Проект идёт на Mac.»\n```text\nПроект идёт на Mac.\n```\nВедёт владелец.')]).place, 'capy');
});

test('a line inside any fence is not a place line', () => {
  const fenced = body => projectPlace([comment('c1', '2026-12-21T10:00:00Z', body)]).place;
  assert.equal(fenced('~~~\nПроект идёт в Capy.\n~~~'), 'mac');
  assert.equal(fenced('````md\n```\nПроект идёт в Capy.\n```\n````'), 'mac');
  assert.equal(fenced('~~~\n```\n~~~\nПроект идёт в Capy.'), 'capy');
});

test('the command reads a saved Linear answer with replies and pages', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-place-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = path.join(dir, 'page-1.json'), second = path.join(dir, 'page-2.json');
  fs.writeFileSync(first, JSON.stringify({ entities: [{ id: 'p1', entityName: 'Project', comments: {
    page: { offset: 0, count: 1, totalCount: 2, hasMore: true },
    items: [{ ...comment('c1', '2026-12-21T10:00:00Z', 'Вопрос'), replies: [comment('c2', '2026-12-21T11:00:00Z', PLACE_LINES.capy)] }] } }] }));
  fs.writeFileSync(second, JSON.stringify({ entities: [{ id: 'p1', entityName: 'Project', comments: {
    page: { offset: 1, count: 1, totalCount: 2, hasMore: false }, items: [idea] } }] }));
  const run = spawnSync(process.execPath, [script, first, second], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { place: 'capy', line: 'Проект идёт в Capy.', commentId: 'c2', createdAt: '2026-12-21T11:00:00Z' });
  assert.equal(spawnSync(process.execPath, [script], { encoding: 'utf8' }).status, 2);
});

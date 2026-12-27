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

test('MONO-1333: an indented code block (4 spaces or tab) is not a place line, while paragraph continuation still counts', () => {
  const from = body => projectPlace([comment('c1', '2026-12-21T10:00:00Z', body)]).place;
  // Indented code blocks at start, after blank line, heading, quote, rule, or fence.
  assert.equal(from('    Проект идёт в Capy.'), 'mac');
  assert.equal(from('\tПроект идёт в Capy.'), 'mac');
  assert.equal(from('   \tПроект идёт в Capy.'), 'mac');
  assert.equal(from('Пример:\n\n    Проект идёт в Capy.'), 'mac');
  assert.equal(from('Пример:\n\n\tПроект идёт в Capy.'), 'mac');
  assert.equal(from('    код\n    Проект идёт в Capy.'), 'mac');
  assert.equal(from('# Заголовок\n    Проект идёт в Capy.'), 'mac');
  assert.equal(from('> Цитата\n    Проект идёт в Capy.'), 'mac');
  assert.equal(from('---\n    Проект идёт в Capy.'), 'mac');
  assert.equal(from('```text\nкод\n```\n    Проект идёт в Capy.'), 'mac');
  // 1-3 spaces, paragraph continuation, tight nested list, and line after indented code still count.
  assert.equal(from('   Проект идёт в Capy.'), 'capy');
  assert.equal(from('Слова владельца:\n    Проект идёт в Capy.'), 'capy');
  assert.equal(from('Слова владельца:\n\tПроект идёт в Capy.'), 'capy');
  assert.equal(from('- Пункт\n  - Вложенный\n    Проект идёт в Capy.'), 'capy');
  assert.equal(from('    код\nПроект идёт в Capy.'), 'capy');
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
  // Pages passed in reverse order still produce the same complete answer.
  const reversed = spawnSync(process.execPath, [script, second, first], { encoding: 'utf8' });
  assert.equal(reversed.status, 0, reversed.stderr);
  assert.deepEqual(JSON.parse(reversed.stdout), { place: 'capy', line: 'Проект идёт в Capy.', commentId: 'c2', createdAt: '2026-12-21T11:00:00Z' });
  assert.equal(spawnSync(process.execPath, [script], { encoding: 'utf8' }).status, 2);
});

test('MONO-1333: incomplete Linear pages fail with code 1 and Russian reason, complete cursor and window sets pass', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-place-pages-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const save = (name, data) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify(data));
    return file;
  };
  const run = (...files) => spawnSync(process.execPath, [script, ...files], { encoding: 'utf8' });

  // Windowed RetrieveEntities response with hasMore: true alone fails.
  const win1 = save('win-1.json', { entities: [{ id: 'p1', entityName: 'Project', comments: {
    page: { offset: 0, count: 1, totalCount: 3, hasMore: true }, items: [idea] } }] });
  const win2More = save('win-2-more.json', { entities: [{ id: 'p1', entityName: 'Project', comments: {
    page: { offset: 1, count: 1, totalCount: 3, hasMore: true }, items: [comment('c2', '2026-12-21T10:00:00Z', 'Обсуждение')] } }] });
  const win3Last = save('win-3-last.json', { entities: [{ id: 'p1', entityName: 'Project', comments: {
    page: { offset: 2, count: 1, totalCount: 3, hasMore: false }, items: [comment('c3', '2026-12-22T10:00:00Z', PLACE_LINES.capy)] } }] });

  for (const args of [[win1], [win1, win2More], [win3Last], [win1, win3Last]]) {
    const res = run(...args);
    assert.equal(res.status, 1, `expected exit 1 for ${args.map(f => path.basename(f)).join(',')}, got ${res.status}: ${res.stdout}`);
    assert.match(res.stderr, /неполн.*страниц|передай.*страниц/i);
  }
  const winAll = run(win1, win2More, win3Last);
  assert.equal(winAll.status, 0, winAll.stderr);
  assert.equal(JSON.parse(winAll.stdout).place, 'capy');

  // Cursor-based response with hasNextPage: true fails until the last page has hasNextPage: false.
  const cur1 = save('cur-1.json', { comments: [idea], hasNextPage: true, cursor: 'abc' });
  const cur2More = save('cur-2-more.json', { comments: [comment('c4', '2026-12-21T10:00:00Z', 'Текст')], hasNextPage: true, cursor: 'def' });
  const cur2Last = save('cur-2-last.json', { comments: [comment('c5', '2026-12-22T10:00:00Z', PLACE_LINES.capy)], hasNextPage: false });

  for (const args of [[cur1], [cur1, cur2More]]) {
    const res = run(...args);
    assert.equal(res.status, 1, `expected exit 1 for ${args.map(f => path.basename(f)).join(',')}`);
    assert.match(res.stderr, /неполн.*страниц|передай.*страниц/i);
  }
  const curAll = run(cur1, cur2Last);
  assert.equal(curAll.status, 0, curAll.stderr);
  assert.equal(JSON.parse(curAll.stdout).place, 'capy');

  // Truncated nested replies (page.hasMore: true) also fails.
  const truncReplies = save('trunc-replies.json', { entities: [{ id: 'p1', entityName: 'Project', comments: {
    page: { offset: 0, count: 1, totalCount: 1, hasMore: false },
    items: [{ ...idea, replies: { page: { offset: 0, count: 0, totalCount: 1, hasMore: true }, items: [] } }] } }] });
  const resReplies = run(truncReplies);
  assert.equal(resReplies.status, 1, resReplies.stdout);
  assert.match(resReplies.stderr, /неполн.*страниц|передай.*страниц/i);
});

test('MONO-1336: rejects non-Project entity with filename and Russian reason', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-place-type-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const save = (name, data) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify(data));
    return file;
  };
  const run = (...files) => spawnSync(process.execPath, [script, ...files], { encoding: 'utf8' });

  // Non-Project entity (real RetrieveEntities shape with type and entityName, and type-only).
  const issueFile = save('issue.json', { entities: [{ id: 'i1', identifier: 'MONO-1336', type: 'Issue', entityName: 'Issue',
    comments: [comment('c1', '2026-12-22T10:00:00Z', PLACE_LINES.capy)] }] });
  const issueRes = run(issueFile);
  assert.equal(issueRes.status, 1, issueRes.stdout);
  assert.ok(issueRes.stderr.includes(issueFile), issueRes.stderr);
  assert.match(issueRes.stderr, /не проект.*Issue/i);

  const docFile = save('doc.json', { entities: [{ id: 'd1', type: 'Document',
    comments: [comment('c1', '2026-12-22T10:00:00Z', PLACE_LINES.capy)] }] });
  const docRes = run(docFile);
  assert.equal(docRes.status, 1, docRes.stdout);
  assert.ok(docRes.stderr.includes(docFile), docRes.stderr);
  assert.match(docRes.stderr, /не проект.*Document/i);
});

test('MONO-1336: rejects pages with different known entityId values', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-place-ids-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const save = (name, data) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify(data));
    return file;
  };
  const run = (...files) => spawnSync(process.execPath, [script, ...files], { encoding: 'utf8' });

  const proj1Page1 = save('p1-page-1.json', { entities: [{ id: 'p1', identifier: 'P-MONO-1', type: 'Project', entityName: 'Project', comments: {
    page: { offset: 0, count: 1, totalCount: 2, hasMore: true }, items: [idea] } }] });
  const proj2Page2 = save('p2-page-2.json', { entities: [{ id: 'p2', identifier: 'P-MONO-2', type: 'Project', entityName: 'Project', comments: {
    page: { offset: 1, count: 1, totalCount: 2, hasMore: false }, items: [comment('c2', '2026-12-22T10:00:00Z', PLACE_LINES.capy)] } }] });
  const mixedRes = run(proj1Page1, proj2Page2);
  assert.equal(mixedRes.status, 1, mixedRes.stdout);
  assert.ok(mixedRes.stderr.includes(proj2Page2), mixedRes.stderr);
  assert.match(mixedRes.stderr, /разн.*проект/i);
});

test('MONO-1336: accepts normal Project responses with type/entityName and responses without type or id', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-place-ok-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const save = (name, data) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify(data));
    return file;
  };
  const run = (...files) => spawnSync(process.execPath, [script, ...files], { encoding: 'utf8' });

  // Normal Project RetrieveEntities response with both type and entityName passes.
  const projReal = save('proj-real.json', { entities: [{ id: 'p1', identifier: 'P-MONO-417', type: 'Project', entityName: 'Project', comments: {
    page: { offset: 0, count: 1, totalCount: 1, hasMore: false }, items: [comment('c3', '2026-12-22T10:00:00Z', PLACE_LINES.capy)] } }] });
  const projRealRes = run(projReal);
  assert.equal(projRealRes.status, 0, projRealRes.stderr);
  assert.equal(JSON.parse(projRealRes.stdout).place, 'capy');

  // Normal Project with type only (without entityName) also passes.
  const projTypeOnly = save('proj-type-only.json', { entities: [{ id: 'p1', type: 'Project',
    comments: [comment('c4', '2026-12-22T10:00:00Z', PLACE_LINES.capy)] }] });
  const projTypeRes = run(projTypeOnly);
  assert.equal(projTypeRes.status, 0, projTypeRes.stderr);
  assert.equal(JSON.parse(projTypeRes.stdout).place, 'capy');

  // Responses without type or id keep previous behavior (single and mixed with a typed/id page).
  const noMeta = save('no-meta.json', { entities: [{ comments: [comment('c5', '2026-12-22T10:00:00Z', PLACE_LINES.capy)] }] });
  const noMetaRes = run(noMeta);
  assert.equal(noMetaRes.status, 0, noMetaRes.stderr);
  assert.equal(JSON.parse(noMetaRes.stdout).place, 'capy');

  const proj1Page1 = save('p1-page-1.json', { entities: [{ id: 'p1', identifier: 'P-MONO-1', type: 'Project', entityName: 'Project', comments: {
    page: { offset: 0, count: 1, totalCount: 2, hasMore: true }, items: [idea] } }] });
  const noIdPage2 = save('no-id-page-2.json', { entities: [{ comments: {
    page: { offset: 1, count: 1, totalCount: 2, hasMore: false }, items: [comment('c6', '2026-12-22T10:00:00Z', PLACE_LINES.capy)] } }] });
  const partialIdRes = run(proj1Page1, noIdPage2);
  assert.equal(partialIdRes.status, 0, partialIdRes.stderr);
  assert.equal(JSON.parse(partialIdRes.stdout).place, 'capy');
});

test('MONO-1347: cursor pages in reverse order succeed and list_comments with issueId or issueKey is rejected', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-place-1347-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const save = (name, data) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify(data));
    return file;
  };
  const run = (...files) => spawnSync(process.execPath, [script, ...files], { encoding: 'utf8' });

  const cur1 = save('cur-1.json', { comments: [idea], hasNextPage: true, cursor: 'abc' });
  const cur2 = save('cur-2.json', { comments: [comment('c2', '2026-12-21T10:00:00Z', 'Обсуждение')], hasNextPage: true, cursor: 'def' });
  const cur3Last = save('cur-3-last.json', { comments: [comment('c3', '2026-12-22T10:00:00Z', PLACE_LINES.capy)], hasNextPage: false });

  // Complete cursor sets pass in reverse or arbitrary order.
  for (const args of [[cur3Last, cur1], [cur2, cur3Last, cur1]]) {
    const res = run(...args);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), { place: 'capy', line: 'Проект идёт в Capy.', commentId: 'c3', createdAt: '2026-12-22T10:00:00Z' });
  }
  // Incomplete cursor sets without a terminal page still fail.
  for (const args of [[cur1], [cur2, cur1]]) {
    const res = run(...args);
    assert.equal(res.status, 1, res.stdout);
    assert.match(res.stderr, /неполн.*hasNextPage: true/i);
  }

  // list_comments responses carrying issueId or issueKey are rejected as Issue, not Project.
  const issueCursor = save('issue-cursor.json', { issueId: 'issue-uuid-1', comments: [comment('c4', '2026-12-22T10:00:00Z', PLACE_LINES.capy)], hasNextPage: false });
  const issueArray = save('issue-array.json', { issueId: 'issue-uuid-1', comments: [comment('c5', '2026-12-22T10:00:00Z', PLACE_LINES.capy)] });
  const issueKeyOnly = save('issue-key.json', { issueKey: 'MONO-1347', comments: [comment('c6', '2026-12-22T10:00:00Z', PLACE_LINES.capy)], hasNextPage: false });
  const validProject = save('project.json', { entities: [{ id: 'p1', entityName: 'Project', comments: [idea] }] });

  for (const [args, badFile] of [[[issueCursor], issueCursor], [[issueArray], issueArray], [[issueKeyOnly], issueKeyOnly], [[validProject, issueCursor], issueCursor]]) {
    const res = run(...args);
    assert.equal(res.status, 1, res.stdout);
    assert.ok(res.stderr.includes(badFile), res.stderr);
    assert.match(res.stderr, /не проект.*Issue/i);
  }
});
